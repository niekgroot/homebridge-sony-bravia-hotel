// Server side of the custom settings page. Its test only reads from the
// television (status, model, MAC address, inputs): it never sends a command that
// changes the television, so testing cannot turn it on. It saves the MAC address
// and network it reads where the plugin keeps them, for Wake-on-LAN.
const net = require('node:net');
const { HomebridgePluginUiServer, RequestError } = require('@homebridge/plugin-ui-utils');
const { Bravia, BraviaConnectionError, INPUT_SOURCES, PICTURE_OFF } = require('../Bravia.js');
const { storedFile, readStored, writeStored, learnWake } = require('../StoredSettings.js');
const { parseMac } = require('../WakeOnLan.js');

const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*\.?$/;

const SOURCES = Object.entries(INPUT_SOURCES).map(([source, { label }]) => ({ source, label }));
const sourceOf = uri => Object.keys(INPUT_SOURCES).find(source => INPUT_SOURCES[source].uri === uri);

class SonyBraviaHotelUiServer extends HomebridgePluginUiServer {
    constructor() {
        super();
        this.onRequest('/sources', () => SOURCES);
        this.onRequest('/test', this.test.bind(this));
        this.ready();
    }

    async test(payload = {}) {
        const host = typeof payload.host === 'string' ? payload.host.trim() : '';
        if (!host || (net.isIP(host) === 0 && (!HOSTNAME_PATTERN.test(host) || /^[\d.]+$/.test(host)))) {
            throw new RequestError('Enter a valid IP address or hostname.', { status: 400 });
        }
        const port = Number(payload.port ?? 80);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new RequestError('The port must be 1 to 65535.', { status: 400 });
        }

        const tv = new Bravia({ host, port, psk: typeof payload.psk === 'string' ? payload.psk : '', timeout: 5000 });
        try {
            const status = await tv.getStatus();
            if (status.keyError) throw status.keyError;
            // Not essential: a television may refuse these, as in standby
            const information = await tv.getInformation().catch(() => ({}));
            const network = await tv.getNetwork().catch(() => ({}));
            const inputs = await tv.getInputs().catch(() => []);
            return {
                power: status.power,
                panelOff: status.savingMode === PICTURE_OFF,
                volume: status.volume,
                mute: status.mute,
                inputLabel: status.inputTitle,
                model: information.model ?? '',
                ...this.saveWake(host, port, network, information.mac),
                inputs: inputs.map(({ title, uri }) => ({ title, source: sourceOf(uri) })).filter(input => input.source)
            };
        } catch (error) {
            const message = error.code === 'ENOTFOUND'
                ? `${host} is not a known hostname.`
                : error instanceof BraviaConnectionError
                    ? `${error.message}. The television may be in standby, off the network: turn it on and test again.`
                    : `${error.message}.`;
            throw new RequestError(message, { status: 502 });
        }
    }

    // Save what Wake-on-LAN needs, if the television reported it. Returns the
    // MAC address known, now or from before, and whether it is saved.
    saveWake(host, port, network, systemMac) {
        let stored = { inputs: {} };
        try {
            const file = storedFile(this.homebridgeStoragePath, host, port);
            stored = readStored(file);
            if (learnWake(stored, network, systemMac)) writeStored(file, stored);
            return { mac: stored.mac ?? '', macSaved: Boolean(parseMac(stored.mac)) };
        } catch (error) {
            console.error(`Could not save the MAC address of ${host}: ${error.message}`);
            return { mac: stored.mac ?? '', macSaved: false };
        }
    }
}

new SonyBraviaHotelUiServer();
