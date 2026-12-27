// Client for the REST API and the remote control service (IRCC) of Sony BRAVIA
// televisions in hotel mode, authenticated with a pre-shared key (X-Auth-PSK).
//
// The methods are those a KD-65X7000G in hotel mode answers. It supports fewer
// than Sony documents for its professional displays: it has no
// getCurrentExternalInputsStatus, for example, so inputs are listed with
// getContentList, and its remote control service is /sony/IRCC, not /sony/ircc.
//
// Requests are sent one at a time, each on its own connection.

const http = require('http');

// Input sources, by name. The code identifies the input in HomeKit, so codes
// must not change.
const INPUT_SOURCES = {
    HDMI1: { code: 1, uri: 'extInput:hdmi?port=1', label: 'HDMI 1' },
    HDMI2: { code: 2, uri: 'extInput:hdmi?port=2', label: 'HDMI 2' },
    HDMI3: { code: 3, uri: 'extInput:hdmi?port=3', label: 'HDMI 3' },
    HDMI4: { code: 4, uri: 'extInput:hdmi?port=4', label: 'HDMI 4' },
    COMPOSITE1: { code: 11, uri: 'extInput:composite?port=1', label: 'Composite 1' },
    COMPOSITE2: { code: 12, uri: 'extInput:composite?port=2', label: 'Composite 2' },
    COMPONENT1: { code: 21, uri: 'extInput:component?port=1', label: 'Component 1' },
    SCART1: { code: 31, uri: 'extInput:scart?port=1', label: 'SCART 1' },
    SCREEN_MIRRORING: { code: 41, uri: 'extInput:widi?port=1', label: 'Screen Mirroring' }
};

// Remote control codes, as getRemoteControllerInfo reports them
const KEYS = {
    UP: 'AAAAAQAAAAEAAAB0Aw==',
    DOWN: 'AAAAAQAAAAEAAAB1Aw==',
    LEFT: 'AAAAAQAAAAEAAAA0Aw==',
    RIGHT: 'AAAAAQAAAAEAAAAzAw==',
    ENTER: 'AAAAAQAAAAEAAABlAw==',
    RETURN: 'AAAAAgAAAJcAAAAjAw==',
    EXIT: 'AAAAAQAAAAEAAABjAw==',
    HOME: 'AAAAAQAAAAEAAABgAw==',
    OPTIONS: 'AAAAAgAAAJcAAAA2Aw==',
    DISPLAY: 'AAAAAQAAAAEAAAA6Aw==',
    PLAY: 'AAAAAgAAAJcAAAAaAw==',
    PAUSE: 'AAAAAgAAAJcAAAAZAw==',
    STOP: 'AAAAAgAAAJcAAAAYAw==',
    REWIND: 'AAAAAgAAAJcAAAAbAw==',
    FAST_FORWARD: 'AAAAAgAAAJcAAAAcAw=='
};

const PICTURE_OFF = 'pictureOff';
const NO_SUCH_METHOD = 12;
const POWER_ON_UNSUPPORTED = 15; // the reply to power on from a KDL-42W800B in standby

class BraviaError extends Error {}

// The television could not be reached, or did not reply in time: as when it is
// in standby and off the network
class BraviaConnectionError extends BraviaError {}

// The television refused the pre-shared key
class BraviaAuthError extends BraviaError {}

// The television replied with an error
class BraviaApiError extends BraviaError {
    constructor(method, code, message) {
        super(`${method}: ${message} (${code})`);
        this.code = code;
    }
}

class Bravia {
    // host, port (80), psk, timeout in ms for a whole request (5000), log
    // (debug messages; the key is never logged)
    constructor({ host, port = 80, psk, timeout = 5000, log }) {
        this.host = host;
        this.port = port;
        this.psk = psk === undefined || psk === null ? '' : String(psk);
        this.timeout = timeout;
        this.log = log;
        this.id = 0;
        this.queue = Promise.resolve();
    }

    // --- Status ---

    // Everything polled. Only power is known while the television is in standby;
    // a value it does not report is null. keyError is set if it refused the key.
    async getStatus() {
        const status = {
            power: await this.getPower(),
            savingMode: null, volume: null, mute: null, uri: null, inputTitle: null, keyError: null
        };
        if (!status.power) return status;

        const optional = async read => {
            try {
                return await read();
            } catch (error) {
                if (error instanceof BraviaConnectionError) throw error;
                if (error instanceof BraviaAuthError) status.keyError = error;
                return null;
            }
        };
        status.savingMode = await optional(() => this.getPowerSavingMode());
        Object.assign(status, await optional(() => this.getVolume()));
        // Refused while no input is shown, for example in an app
        const content = await optional(() => this.call('avContent', 'getPlayingContentInfo'));
        status.uri = content?.[0]?.uri ?? null;
        status.inputTitle = content?.[0]?.title ?? null;
        return status;
    }

    // On (true) or in standby. Does not need the key.
    async getPower(timeout) {
        const [result] = await this.call('system', 'getPowerStatus', undefined, { timeout });
        return result?.status === 'active';
    }

    async getVolume() {
        const [outputs] = await this.call('audio', 'getVolumeInformation');
        const list = Array.isArray(outputs) ? outputs : [];
        const output = list.find(entry => entry.target === 'speaker') ?? list[0];
        return { volume: output?.volume ?? null, mute: output?.mute ?? null };
    }

    // off, low, high or pictureOff
    async getPowerSavingMode() {
        const [result] = await this.call('system', 'getPowerSavingMode');
        return result?.mode ?? null;
    }

    async getInformation() {
        const [result] = await this.call('system', 'getSystemInformation');
        return { model: result?.model ?? '', serial: result?.serial ?? '', mac: result?.macAddr ?? '' };
    }

    // MAC address and netmask of the interface in use, for Wake-on-LAN
    async getNetwork() {
        const [interfaces] = await this.call('system', 'getNetworkSettings');
        const list = Array.isArray(interfaces) ? interfaces : [];
        const used = list.find(entry => entry.ipAddrV4 === this.host) ?? list[0];
        return { mac: used?.hwAddr ?? '', address: used?.ipAddrV4 ?? '', netmask: used?.netmask ?? '' };
    }

    // The external inputs the television has: [{ title, uri }]
    async getInputs() {
        const [sources] = await this.call('avContent', 'getSourceList', { scheme: 'extInput' });
        const inputs = [];
        for (const { source } of Array.isArray(sources) ? sources : []) {
            const [list] = await this.call('avContent', 'getContentList', { source, stIdx: 0, cnt: 50 });
            for (const { title, uri } of Array.isArray(list) ? list : []) inputs.push({ title, uri });
        }
        return inputs;
    }

    // --- Commands ---

    async setPower(on) {
        await this.call('system', 'setPowerStatus', { status: Boolean(on) });
    }

    async setPowerSavingMode(mode) {
        await this.call('system', 'setPowerSavingMode', { mode });
    }

    async setVolume(volume) {
        await this.changeVolume(String(Math.max(0, Math.min(100, Math.round(volume)))));
    }

    async volumeStep(up) {
        await this.changeVolume(up ? '+1' : '-1');
    }

    async changeVolume(volume) {
        await this.call('audio', 'setAudioVolume', { target: 'speaker', volume });
    }

    async setMute(mute) {
        await this.call('audio', 'setAudioMute', { status: Boolean(mute) });
    }

    async setInput(uri) {
        await this.call('avContent', 'setPlayContent', { uri });
    }

    // Press a key of the remote control, by its code
    async remoteKey(code) {
        const body = '<?xml version="1.0" encoding="utf-8"?>' +
            '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
            '<s:Body><u:X_SendIRCC xmlns:u="urn:schemas-sony-com:service:IRCC:1">' +
            `<IRCCCode>${code}</IRCCCode></u:X_SendIRCC></s:Body></s:Envelope>`;
        const { status, text } = await this.enqueue('/sony/IRCC', body, {
            'Content-Type': 'text/xml; charset=UTF-8',
            SOAPACTION: '"urn:schemas-sony-com:service:IRCC:1#X_SendIRCC"'
        });
        if (status === 401 || status === 403) throw new BraviaAuthError('The television refused the pre-shared key');
        if (status !== 200) {
            const [, reason] = /<errorDescription>([^<]*)</.exec(text) ?? [];
            throw new BraviaApiError('Remote key', status, reason ?? 'refused');
        }
    }

    // --- Requests ---

    // Call a REST API method and return its result (an array)
    async call(service, method, params, { timeout } = {}) {
        const body = JSON.stringify({
            method, version: '1.0', id: ++this.id, params: params === undefined ? [] : [params]
        });
        const { status, text } = await this.enqueue(`/sony/${service}`, body, { 'Content-Type': 'application/json' }, timeout);

        let reply;
        try {
            reply = JSON.parse(text);
        } catch {
            if (status === 401 || status === 403) throw new BraviaAuthError('The television refused the pre-shared key');
            throw new BraviaApiError(method, status, `unexpected reply from /sony/${service}`);
        }
        if (reply?.error) {
            const [code, message] = reply.error;
            if (code === 401 || code === 403) throw new BraviaAuthError('The television refused the pre-shared key');
            throw new BraviaApiError(method, code, message);
        }
        if (!Array.isArray(reply?.result)) throw new BraviaApiError(method, status, 'reply without a result');
        return reply.result;
    }

    enqueue(path, body, headers, timeout = this.timeout) {
        const result = this.queue.then(() => this.post(path, body, headers, timeout));
        this.queue = result.catch(() => undefined);
        return result;
    }

    post(path, body, headers, timeout) {
        this.debug(`Sent ${path} ${body}`);
        return new Promise((resolve, reject) => {
            const request = http.request({
                host: this.host,
                port: this.port,
                path,
                method: 'POST',
                agent: false,
                headers: { ...headers, 'X-Auth-PSK': this.psk, 'Content-Length': Buffer.byteLength(body), Connection: 'close' }
            });
            // For the whole request: a socket timeout does not cover connecting
            // to an address that does not answer
            const timer = setTimeout(() => {
                request.destroy(new BraviaConnectionError(`No reply from ${this.host} within ${timeout / 1000} seconds`));
            }, timeout);
            const fail = error => {
                clearTimeout(timer);
                if (error instanceof BraviaError) return reject(error);
                const failure = new BraviaConnectionError(error.message);
                failure.code = error.code;
                reject(failure);
            };
            request.on('error', fail);
            request.on('response', response => {
                const chunks = [];
                response.on('data', chunk => chunks.push(chunk));
                response.on('error', fail);
                response.on('end', () => {
                    clearTimeout(timer);
                    const text = Buffer.concat(chunks).toString('utf8');
                    this.debug(`Recv ${response.statusCode} ${text}`);
                    resolve({ status: response.statusCode, text });
                });
            });
            request.end(body);
        });
    }

    debug(message) {
        if (this.log) this.log.debug(`[Bravia ${this.host}] ${message}`);
    }
}

module.exports = {
    Bravia, BraviaError, BraviaApiError, BraviaAuthError, BraviaConnectionError,
    INPUT_SOURCES, KEYS, PICTURE_OFF, NO_SUCH_METHOD, POWER_ON_UNSUPPORTED
};
