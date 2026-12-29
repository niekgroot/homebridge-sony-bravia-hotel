// A Sony BRAVIA television as a HomeKit television: power, input sources, and a
// television speaker with volume and mute. The television is polled for its
// status; get handlers answer from the last status, so the Home app never waits
// on the television.
//
// Off is one of two things, by the offMode setting:
//   standby     the television's own standby. It may leave the network, so it is
//               turned on with Wake-on-LAN, and one that does not answer is
//               shown as off. Some models stay on the network but refuse to be
//               turned on over the REST API: these are woken the same way.
//   pictureOff  the television stays on, with its panel off and its sound muted,
//               so it stays on the network and can always be reached.
// Whatever the setting, a television with its panel off is shown as off, and
// turning on works from both.

const {
    Bravia, BraviaApiError, BraviaConnectionError,
    INPUT_SOURCES, KEYS, PICTURE_OFF, NO_SUCH_METHOD, POWER_ON_UNSUPPORTED
} = require('./Bravia.js');
const { storedFile, readStored, writeStored, learn } = require('./StoredSettings.js');
const { wake, parseMac, wakeInterfaces } = require('./WakeOnLan.js');

const DEFAULT_INPUTS = [
    { name: 'HDMI 1', source: 'HDMI1' },
    { name: 'HDMI 2', source: 'HDMI2' }
];

// After a change made from HomeKit, a poll that still reports the old value is
// ignored for this long, as the television may take a while to apply it.
const HOLD_MS = { input: 10000, volume: 5000, mute: 5000 };

// Power set from HomeKit is shown until the television reports it, or until this
// long has passed
const POWER_CONFIRM_MS = { on: 120000, off: 30000 };
// How often the television is polled while it is turning on or off, and again
// after a poll it did not answer
const POWER_POLL_MS = 2000;
// Polls in a row that must fail before a television is shown as off, so that one
// lost request does not trigger automations
const POLL_FAILURES = 2;

// Some models leave the network when they go off, come back once for up to about
// 20 seconds, saying they are on (at once or after standby), and leave again. A television that comes back
// this soon after it stopped answering is shown as off until it has kept
// answering for RETURN_STAY_MS. Seen with a KD-65X7000G and a KD-43X7000F, 42 to
// 58 seconds after they stopped answering.
const RETURN_MS = 120000;
const RETURN_STAY_MS = 30000;

// Waking: magic packets are sent, and the television is tried, until it answers
// or this long has passed. A KD-65X7000G
// leaves the network when it goes into standby, and is back for some seconds
// about a minute later.
const WAKE_MS = 120000;
const WAKE_TRY_MS = 2000;
const WAKE_PAUSE_MS = 1000;
// A television that answers in standby may still be about to wake, for this long
// after the last magic packet
const WAKE_SETTLE_MS = 8000;

// Retries for selecting an input while the television is still turning on
const INPUT_RETRIES = 8;
const INPUT_RETRY_DELAY_MS = 2500;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

class BraviaTelevision {
    constructor(platform, accessory, config) {
        this.platform = platform;
        this.accessory = accessory;
        this.config = config;
        this.log = platform.log;
        this.Service = platform.api.hap.Service;
        this.Characteristic = platform.api.hap.Characteristic;
        this.label = config.name;

        this.tv = new Bravia({
            host: config.host,
            port: config.port || 80,
            psk: config.psk,
            timeout: (config.timeout || 5) * 1000,
            log: this.log
        });
        this.pollInterval = Math.max(2, config.pollInterval || 10) * 1000;
        this.offMode = config.offMode === PICTURE_OFF ? PICTURE_OFF : 'standby';
        if (config.mac && !parseMac(config.mac)) {
            this.log.warn(`${this.label}: "${config.mac}" is not a MAC address, ignored`);
        }
        const wakeInterface = config.wakeInterface;
        if (wakeInterface && !wakeInterfaces().some(entry => entry.name === wakeInterface)) {
            this.log.warn(`${this.label}: this server has no network interface ${wakeInterface} for Wake-on-LAN, using all`);
        }

        // What the television last reported. panelOff: on, but showing no picture
        this.state = { reachable: undefined, power: false, panelOff: false, volume: null, mute: null, input: null, uri: null };
        this.hold = {};
        this.failures = 0; // polls in a row without an answer
        this.goneAt = undefined; // when it last stopped answering
        this.returned = undefined; // { onSince } after it came back to the network, while that may be brief
        this.powerTarget = undefined; // { on, since, until } while turning on or off from HomeKit
        this.powerChange = 0; // counts power changes, to abandon an older one
        this.powerBusy = 0; // power changes being sent: polls are ignored meanwhile
        this.waking = undefined; // promise of whether it woke, while waking
        this.inputSelection = 0; // to abandon an older input retry loop
        this.playing = false; // for Play/Pause, as there are separate keys

        this.storageFile = storedFile(platform.api.user.storagePath(), config.host, config.port);
        this.stored = readStored(this.storageFile);

        this.inputs = this.configuredInputs();
        this.setUpServices();
        this.poll();
    }

    // --- Services ---

    setUpServices() {
        const C = this.Characteristic;

        this.accessory.getService(this.Service.AccessoryInformation)
            .setCharacteristic(C.Manufacturer, 'Sony')
            .setCharacteristic(C.Model, this.config.model || this.stored.model || 'BRAVIA')
            .setCharacteristic(C.SerialNumber, this.mac() || this.config.host);

        this.service = this.accessory.addService(this.Service.Television, this.config.name);
        this.service.setCharacteristic(C.ConfiguredName, this.stored.name || this.config.name);
        this.service.getCharacteristic(C.ConfiguredName)
            .onSet(value => this.store(stored => { stored.name = value; }));
        this.service.setCharacteristic(C.SleepDiscoveryMode, C.SleepDiscoveryMode.ALWAYS_DISCOVERABLE);

        this.service.getCharacteristic(C.Active)
            .onGet(() => this.state.power ? C.Active.ACTIVE : C.Active.INACTIVE)
            .onSet(value => this.setPower(value === C.Active.ACTIVE));

        this.service.getCharacteristic(C.ActiveIdentifier)
            .onGet(() => this.activeIdentifier())
            .onSet(value => this.selectInput(value));

        this.service.getCharacteristic(C.RemoteKey)
            .onSet(value => this.remoteKey(value));

        // "View TV Settings" in the Home app opens the television's home menu
        this.service.getCharacteristic(C.PowerModeSelection)
            .onSet(() => this.sendKey(KEYS.HOME, 'Home'));

        this.speaker = this.accessory.addService(this.Service.TelevisionSpeaker, `${this.config.name} Speaker`);
        this.speaker
            .setCharacteristic(C.Active, C.Active.ACTIVE)
            .setCharacteristic(C.VolumeControlType, C.VolumeControlType.ABSOLUTE);
        this.speaker.getCharacteristic(C.Mute)
            .onGet(() => Boolean(this.state.mute))
            .onSet(value => this.setMute(value));
        this.speaker.getCharacteristic(C.Volume)
            .onGet(() => this.state.volume ?? 0)
            .onSet(value => this.setVolume(value));
        // The volume buttons of the Remote in Control Center
        this.speaker.getCharacteristic(C.VolumeSelector)
            .onSet(value => this.volumeStep(value === C.VolumeSelector.INCREMENT));
        this.service.addLinkedService(this.speaker);

        for (const input of this.inputs) {
            const stored = this.stored.inputs[input.source] || {};
            const visibility = stored.hidden ? C.CurrentVisibilityState.HIDDEN : C.CurrentVisibilityState.SHOWN;
            const service = this.accessory.addService(this.Service.InputSource, input.name, `input-${input.source}`);
            service
                .setCharacteristic(C.Identifier, input.code)
                .setCharacteristic(C.ConfiguredName, stored.name || input.name)
                .setCharacteristic(C.IsConfigured, C.IsConfigured.CONFIGURED)
                .setCharacteristic(C.InputSourceType, this.inputSourceType(input.source))
                .setCharacteristic(C.CurrentVisibilityState, visibility)
                .setCharacteristic(C.TargetVisibilityState, visibility);
            service.getCharacteristic(C.ConfiguredName)
                .onSet(value => this.storeInput(input.source, { name: value }));
            service.getCharacteristic(C.TargetVisibilityState)
                .onSet(value => {
                    const hidden = value === C.TargetVisibilityState.HIDDEN;
                    service.updateCharacteristic(C.CurrentVisibilityState,
                        hidden ? C.CurrentVisibilityState.HIDDEN : C.CurrentVisibilityState.SHOWN);
                    this.storeInput(input.source, { hidden });
                });
            this.service.addLinkedService(service);
        }
        // Without this, the Home app lists the inputs in no particular order
        this.service.setCharacteristic(C.DisplayOrder,
            this.platform.api.hap.encode(1, this.inputs.map(input => input.code)).toString('base64'));
    }

    // The inputs from the configuration: { name, source, code, uri }; the
    // defaults if there are none. A source given more than once is used once.
    configuredInputs() {
        const configured = Array.isArray(this.config.inputs) && this.config.inputs.length
            ? this.config.inputs : DEFAULT_INPUTS;
        const inputs = [];
        for (const entry of configured) {
            const source = String(entry?.source).toUpperCase();
            if (!Object.hasOwn(INPUT_SOURCES, source)) {
                this.log.warn(`${this.label}: unknown input source "${entry?.source}", left out`);
                continue;
            }
            if (inputs.some(input => input.source === source)) {
                this.log.warn(`${this.label}: input source "${source}" is configured more than once, used once`);
                continue;
            }
            const { code, uri, label } = INPUT_SOURCES[source];
            inputs.push({ name: entry.name || label, source, code, uri });
        }
        return inputs;
    }

    inputSourceType(source) {
        const T = this.Characteristic.InputSourceType;
        if (source.startsWith('HDMI')) return T.HDMI;
        if (source.startsWith('COMPONENT')) return T.COMPONENT_VIDEO;
        if (source.startsWith('COMPOSITE') || source.startsWith('SCART')) return T.COMPOSITE_VIDEO;
        if (source === 'SCREEN_MIRRORING') return T.AIRPLAY;
        return T.OTHER;
    }

    // The current input, or the first input if the television reports none yet
    activeIdentifier() {
        return this.state.input ?? this.inputs[0]?.code ?? 0;
    }

    stop() {
        this.stopped = true;
        this.powerChange++;
        this.inputSelection++;
        clearTimeout(this.pollTimer);
    }

    // --- Polling ---

    async poll() {
        clearTimeout(this.pollTimer);
        const change = this.powerChange;
        // A power change was started since: the status may be from before it
        const outdated = () => this.powerBusy > 0 || Boolean(this.waking) || change !== this.powerChange;
        let next = this.pollInterval;
        if (!outdated()) {
            try {
                const status = await this.tv.getStatus();
                if (!outdated()) await this.answered(status);
            } catch (error) {
                if (!outdated()) next = this.notAnswered(error);
            }
        }
        // pollSoon may have set an earlier poll meanwhile
        clearTimeout(this.pollTimer);
        if (this.stopped) return;
        this.pollTimer = setTimeout(() => this.poll(), this.powerTarget || outdated() ? POWER_POLL_MS : next);
    }

    async answered(status) {
        this.failures = 0;
        const cameBack = this.state.reachable === false;
        const panelOff = status.savingMode === PICTURE_OFF;
        const returning = this.onlyReturning(status.power && !panelOff, cameBack);
        if (this.state.reachable !== true) {
            this.log.info(`${this.label}: connected to ${this.config.host}, ${status.power ? 'on' : 'in standby'}`);
        }
        this.state.reachable = true;

        if (status.keyError && !this.keyRefused) {
            this.log.error(`${this.label}: ${status.keyError.message}: set the same key in the plugin as on the television`);
        }
        this.keyRefused = Boolean(status.keyError);

        this.state.panelOff = panelOff;
        this.applyPower(status.power && !panelOff && !returning);
        this.applyInput(status);
        for (const key of ['volume', 'mute']) this.applyValue(key, status[key]);
        this.update();

        if (!this.informationRead && !this.keyRefused) await this.readInformation();
        // The picture was turned on with the television's own remote: give back
        // the sound too
        if (status.power && !returning && status.savingMode && !this.state.panelOff && this.stored.pictureOff && !this.powerTarget) {
            await this.restoreSound().catch(error => this.log.debug(`${this.label}: could not restore the sound: ${error.message}`));
        }
    }

    // Whether a television that says it is on came back to the network only just
    // after it left, so that it is probably about to leave again. It may report
    // standby first, and on some seconds later.
    onlyReturning(on, cameBack) {
        const now = Date.now();
        if (this.powerTarget) this.returned = undefined;
        else if (cameBack && now - this.goneAt < RETURN_MS) this.returned = { onSince: undefined };
        if (!this.returned) return false;
        if (!on) {
            this.returned.onSince = undefined;
            // It stays in standby on the network
            if (now - this.goneAt >= RETURN_MS) this.returned = undefined;
            return false;
        }
        if (this.returned.onSince === undefined) {
            this.returned.onSince = now;
            this.log.info(`${this.label}: says it is on, ${Math.round((now - this.goneAt) / 1000)} seconds after it left the network; ` +
                `shown as off unless it keeps answering for ${RETURN_STAY_MS / 1000} seconds`);
        } else if (now - this.returned.onSince >= RETURN_STAY_MS) {
            this.log.info(`${this.label}: kept answering, shown as on`);
            this.returned = undefined;
        }
        return Boolean(this.returned);
    }

    // Returns how long to wait before the next poll
    notAnswered(error) {
        this.failures++;
        if (this.powerTarget?.on && Date.now() < this.powerTarget.until) {
            this.log.debug(`${this.label}: no status while turning on (${error.message})`);
            return POWER_POLL_MS;
        }
        if (this.powerTarget && !this.powerTarget.on) {
            // Turned off, and gone from the network: that is off
            this.log.debug(`${this.label}: off confirmed: no answer (${error.message})`);
            this.powerTarget = undefined;
        } else if (this.failures < POLL_FAILURES) {
            this.log.debug(`${this.label}: no status (${error.message}), trying again`);
            return POWER_POLL_MS;
        }
        this.powerTimedOut();
        if (this.returned) {
            this.log.info(`${this.label}: left the network again, still shown as off`);
            this.returned = undefined;
        } else if (this.state.reachable !== false) {
            if (this.state.reachable) this.goneAt = Date.now();
            this.log.info(`${this.label}: no answer from ${this.config.host} (${error.message})`);
        }
        this.state.reachable = false;
        this.state.power = false;
        this.state.panelOff = false;
        this.update();
        return this.pollInterval;
    }

    // Show this power state until the television reports it
    setPowerTarget(on) {
        const now = Date.now();
        this.powerTarget = { on, since: now, until: now + POWER_CONFIRM_MS[on ? 'on' : 'off'] };
        this.returned = undefined;
        this.state.power = on;
    }

    // Give up waiting for the television to report the power set from HomeKit
    powerTimedOut() {
        if (!this.powerTarget) return;
        const { on } = this.powerTarget;
        this.powerTarget = undefined;
        this.log.warn(`${this.label}: the television did not report ${on ? 'on' : 'off'} within ` +
            `${POWER_CONFIRM_MS[on ? 'on' : 'off'] / 1000} seconds; showing what it reports`);
    }

    // Power from a status: the power set from HomeKit is kept until the
    // television reports it, or until that has taken too long
    applyPower(power) {
        const target = this.powerTarget;
        if (target && power === target.on) {
            this.powerTarget = undefined;
            this.log.debug(`${this.label}: ${power ? 'on' : 'off'} confirmed after ${((Date.now() - target.since) / 1000).toFixed(1)} seconds`);
        } else if (target && Date.now() < target.until) {
            return;
        } else if (target) {
            this.powerTimedOut();
        }
        this.state.power = power;
    }

    applyInput({ uri, inputTitle }) {
        if (!uri) return;
        const input = this.inputs.find(entry => entry.uri === uri);
        if (!input && uri !== this.state.uri) {
            this.log.info(`${this.label}: the television is on ${inputTitle || uri}, which is not configured as an input`);
        }
        this.state.uri = uri;
        if (input) this.applyValue('input', input.code);
    }

    applyValue(key, value) {
        if (value === null || value === undefined) return;
        // While a HomeKit change is being applied, keep showing it
        if (this.hold[key] > Date.now() && value !== this.state[key]) return;
        delete this.hold[key];
        this.state[key] = value;
    }

    // Poll again soon, to show a change the television makes after a command
    pollSoon(ms = 2000) {
        if (this.stopped) return;
        clearTimeout(this.pollTimer);
        this.pollTimer = setTimeout(() => this.poll(), ms);
    }

    update() {
        const C = this.Characteristic;
        if (this.shownPower !== undefined && this.shownPower !== this.state.power) {
            this.log.info(`${this.label}: shown as ${this.state.power ? 'on' : 'off'}`);
        }
        this.shownPower = this.state.power;
        this.service.updateCharacteristic(C.Active, this.state.power ? C.Active.ACTIVE : C.Active.INACTIVE);
        if (this.state.input !== null) this.service.updateCharacteristic(C.ActiveIdentifier, this.state.input);
        if (this.state.volume !== null) this.speaker.updateCharacteristic(C.Volume, this.state.volume);
        if (this.state.mute !== null) this.speaker.updateCharacteristic(C.Mute, this.state.mute);
    }

    // Model, serial number, and what Wake-on-LAN needs, which is kept for when
    // the television is off the network
    async readInformation() {
        const C = this.Characteristic;
        const info = this.accessory.getService(this.Service.AccessoryInformation);
        try {
            const information = await this.tv.getInformation();
            const { model, serial } = information;
            const network = await this.tv.getNetwork().catch(error => {
                if (error instanceof BraviaConnectionError) throw error;
                return {};
            });
            if (learn(this.stored, network, information)) this.store();
            if (model && !this.config.model) info.updateCharacteristic(C.Model, model);
            if (serial || this.mac()) info.updateCharacteristic(C.SerialNumber, serial || this.mac());
            this.informationRead = true;
            this.log.info(`${this.label}: ${model || 'model unknown'}, MAC address ${this.mac() || 'unknown'}`);
        } catch (error) {
            this.log.debug(`${this.label}: could not read the model and MAC address: ${error.message}`);
        }
    }

    // --- Power ---

    async setPower(on) {
        this.log.info(`${this.label}: turning ${on ? 'on' : 'off'}`);
        await this.command(`turning ${on ? 'on' : 'off'}`, () => (on ? this.turnOn() : this.turnOff()));
    }

    // Turn on, once: HomeKit may set Active and ActiveIdentifier together.
    // Returns once the television was told to; it may still be waking.
    turnOn() {
        if (this.waking && this.powerTarget?.on) return Promise.resolve();
        if (!this.turningOn) {
            this.turningOn = this.changingPower(change => this.switchOn(change))
                .finally(() => { this.turningOn = undefined; });
        }
        return this.turningOn;
    }

    turnOff() {
        return this.changingPower(change => this.switchOff(change));
    }

    // Run power changes one after the other, with polls ignored meanwhile
    changingPower(action) {
        const change = ++this.powerChange;
        this.powerBusy++;
        const result = (this.powerQueue ?? Promise.resolve())
            .then(() => (change === this.powerChange ? action(change) : undefined))
            .finally(() => {
                this.powerBusy--;
                this.pollSoon(POWER_POLL_MS);
            });
        this.powerQueue = result.catch(() => undefined);
        return result;
    }

    async switchOn(change) {
        // Not tried first if it did not answer the last poll: that would take
        // the whole timeout
        if (this.state.reachable !== false) {
            try {
                // It says it is on, but is about to leave the network
                if (this.returned?.onSince !== undefined) await this.tv.setPower(true);
                await this.showPicture();
                this.setPowerTarget(true);
                this.update();
                return;
            } catch (error) {
                const refused = error instanceof BraviaApiError && error.code === POWER_ON_UNSUPPORTED;
                if (!refused && !(error instanceof BraviaConnectionError)) throw error;
                this.log.debug(`${this.label}: not turned on (${error.message}), waking it`);
            }
        }
        if (!this.mac()) {
            throw new Error('it has to be woken, and its MAC address is not known yet: turn it on once, or set the MAC address');
        }
        await wake(this.mac(), this.wakeAddresses());
        this.setPowerTarget(true);
        this.update();
        this.setWaking(this.wakeUp(change));
    }

    // While this promise is pending, polls are ignored
    setWaking(promise) {
        const waking = promise.finally(() => {
            if (this.waking !== waking) return; // replaced by a later change
            this.waking = undefined;
            this.pollSoon(0);
        });
        this.waking = waking;
    }

    async switchOff(change) {
        const waking = this.waking;
        if (waking) {
            // It may answer only later: turn it off when it does
            this.setPowerTarget(false);
            this.update();
            this.setWaking(waking.then(() => this.turnOffWhenAwake(change)));
            return;
        }
        try {
            if (this.offMode === PICTURE_OFF) await this.hidePicture();
            else await this.tv.setPower(false);
        } catch (error) {
            if (error instanceof BraviaConnectionError && this.state.reachable === false) {
                this.log.info(`${this.label}: it does not answer, so it is taken to be off already`);
                this.state.power = false;
                this.update();
                return;
            }
            if (error instanceof BraviaApiError && error.code === NO_SUCH_METHOD && this.offMode === PICTURE_OFF) {
                throw new Error(`the television cannot turn its picture off (${error.message}): set the off mode to standby`);
            }
            throw error;
        }
        this.setPowerTarget(false);
        this.update();
    }

    // Send magic packets until the television answers, then turn it on fully.
    // Resolves to whether it did.
    async wakeUp(change) {
        const started = Date.now();
        let reason = 'no answer';
        while (Date.now() - started < WAKE_MS) {
            if (change !== this.powerChange) return false;
            try {
                await this.tv.getPower(WAKE_TRY_MS);
                if (change !== this.powerChange) return false;
                await this.showPicture();
                this.setPowerTarget(true); // from now, as it is only starting
                this.state.reachable = true;
                this.failures = 0;
                this.log.info(`${this.label}: awake after ${((Date.now() - started) / 1000).toFixed(1)} seconds`);
                return true;
            } catch (error) {
                reason = error.message;
                this.log.debug(`${this.label}: not awake yet (${reason})`);
            }
            await delay(WAKE_PAUSE_MS);
            if (change !== this.powerChange) return false;
            await wake(this.mac(), this.wakeAddresses())
                .catch(error => this.log.debug(`${this.label}: magic packet not sent: ${error.message}`));
        }
        this.log.error(`${this.label}: did not wake within ${WAKE_MS / 1000} seconds (${reason}). Check that Remote Start is on ` +
            'on the television, and that magic packets from the Homebridge server reach its network');
        this.powerTarget = undefined;
        this.state.reachable = false;
        this.state.power = false;
        this.update();
        return false;
    }

    // Turned off while it was being woken: magic packets were sent, so it may
    // still come up
    async turnOffWhenAwake(change) {
        const started = Date.now();
        const until = started + WAKE_MS;
        while (Date.now() < until && change === this.powerChange) {
            try {
                const on = await this.tv.getPower(WAKE_TRY_MS);
                if (change !== this.powerChange) return false;
                if (!on && Date.now() - started < WAKE_SETTLE_MS) {
                    await delay(WAKE_PAUSE_MS);
                    continue;
                }
                if (this.offMode === PICTURE_OFF) await this.hidePicture();
                else await this.tv.setPower(false);
                return false;
            } catch (error) {
                this.log.debug(`${this.label}: not turned off yet (${error.message})`);
            }
            await delay(WAKE_PAUSE_MS);
        }
        return false;
    }

    // Panel off and sound muted, with what is needed to undo it kept
    async hidePicture() {
        const savingMode = await this.tv.getPowerSavingMode();
        if (savingMode === PICTURE_OFF) return;
        const { mute } = await this.tv.getVolume();
        this.store(stored => { stored.pictureOff = { savingMode: savingMode ?? 'off', muted: mute === false }; });
        try {
            if (mute === false) await this.tv.setMute(true);
            await this.tv.setPowerSavingMode(PICTURE_OFF);
        } catch (error) {
            if (!(error instanceof BraviaConnectionError)) await this.restoreSound().catch(() => undefined);
            throw error;
        }
    }

    // Out of standby, panel on, and the sound as it was
    async showPicture() {
        if (!await this.tv.getPower()) await this.tv.setPower(true);
        let savingMode = null;
        try {
            savingMode = await this.tv.getPowerSavingMode();
        } catch (error) {
            // Just out of standby it may refuse; a television without the
            // method has no panel to turn on
            if (!(error instanceof BraviaApiError)) throw error;
        }
        if (savingMode === PICTURE_OFF) {
            await this.tv.setPowerSavingMode(this.stored.pictureOff?.savingMode ?? 'off');
        }
        await this.restoreSound();
    }

    async restoreSound() {
        if (!this.stored.pictureOff) return;
        if (this.stored.pictureOff.muted) {
            await this.tv.setMute(false);
            this.held('mute', false);
        }
        this.store(stored => { delete stored.pictureOff; });
        this.update();
    }

    mac() {
        return [this.config.mac, this.stored.mac].find(mac => parseMac(mac));
    }

    // Where to send magic packets: the broadcast address of the chosen interface;
    // else of all interfaces, of the television's network (reached through a router
    // that forwards directed broadcasts), and the television itself (reached while
    // the router knows its MAC address)
    wakeAddresses() {
        const interfaces = wakeInterfaces();
        const chosen = interfaces.filter(entry => entry.name === this.config.wakeInterface);
        if (chosen.length) return chosen.map(entry => entry.broadcast);
        return [...new Set([...interfaces.map(entry => entry.broadcast), this.stored.broadcast, this.config.host].filter(Boolean))];
    }

    // --- Commands from HomeKit ---

    // Run a command; a failure is logged and shown in HomeKit as no response
    async command(description, action) {
        try {
            return await action();
        } catch (error) {
            this.log.error(`${this.label}: ${description} failed: ${error.message}`);
            throw this.noResponse();
        }
    }

    noResponse() {
        const { HapStatusError, HAPStatus } = this.platform.api.hap;
        return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    // Refuse a command that cannot be answered while the television is waking,
    // as HomeKit would wait for it, or that could turn its panel or sound on
    refuseWhileOff(description) {
        const reason = this.waking ? 'the television is turning on or off'
            : this.state.panelOff && !this.state.power ? 'the picture is off' : undefined;
        if (!reason) return;
        this.log.info(`${this.label}: ${description} not sent: ${reason}`);
        throw this.noResponse();
    }

    held(key, value) {
        this.state[key] = value;
        this.hold[key] = Date.now() + HOLD_MS[key];
    }

    async selectInput(code) {
        const input = this.inputs.find(entry => entry.code === code);
        if (!input) {
            this.log.warn(`${this.label}: input ${code} is not configured`);
            throw this.noResponse();
        }
        const selection = ++this.inputSelection;

        if (this.state.power && !this.powerTarget && !this.powerBusy && !this.waking) {
            this.log.info(`${this.label}: selecting input ${input.name}`);
            await this.command(`selecting input ${input.name}`, () => this.tv.setInput(input.uri));
            this.held('input', code);
            this.pollSoon();
            return;
        }

        // Selecting an input of a television that is off turns it on first. While
        // it is starting it may refuse the input or not answer, so this is
        // retried in the background, and HomeKit shows the input meanwhile.
        this.log.info(`${this.label}: turning on to select input ${input.name}`);
        if (!this.state.power || !this.powerTarget?.on) await this.command('turning on', () => this.turnOn());
        this.held('input', code);
        this.update();
        this.selectWhenOn(input, selection);
    }

    async selectWhenOn(input, selection) {
        if (this.turningOn) await this.turningOn.catch(() => undefined);
        const change = this.powerChange;
        if (this.waking && !await this.waking) return;
        for (let attempt = 1; attempt <= INPUT_RETRIES; attempt++) {
            // Another input was chosen, or the television turned off
            if (selection !== this.inputSelection || change !== this.powerChange) return;
            this.held('input', input.code); // keep showing it while retrying
            try {
                await this.tv.setInput(input.uri);
                this.held('input', input.code);
                this.pollSoon();
                return;
            } catch (error) {
                if (attempt === INPUT_RETRIES) {
                    this.log.error(`${this.label}: selecting input ${input.name} failed: ${error.message}`);
                    delete this.hold.input;
                    this.pollSoon(0);
                    return;
                }
                this.log.debug(`${this.label}: input ${input.name} not selected yet (${error.message}), retrying`);
                await delay(INPUT_RETRY_DELAY_MS);
            }
        }
    }

    async setVolume(volume) {
        this.refuseWhileOff('volume');
        this.log.info(`${this.label}: volume ${volume}`);
        await this.command('setting the volume', () => this.tv.setVolume(volume));
        this.held('volume', volume);
    }

    async setMute(mute) {
        this.refuseWhileOff(mute ? 'mute' : 'unmute');
        this.log.info(`${this.label}: ${mute ? 'muting' : 'unmuting'}`);
        await this.command(mute ? 'muting' : 'unmuting', () => this.tv.setMute(mute));
        this.held('mute', Boolean(mute));
    }

    async volumeStep(up) {
        this.refuseWhileOff(`volume ${up ? 'up' : 'down'}`);
        this.log.debug(`${this.label}: volume ${up ? 'up' : 'down'}`);
        await this.command(`volume ${up ? 'up' : 'down'}`, () => this.tv.volumeStep(up));
        // The television sets the new volume: show it at the next poll
        delete this.hold.volume;
        this.pollSoon(1000);
    }

    // Keys of the Remote in Control Center, sent as remote control codes
    async remoteKey(value) {
        const K = this.Characteristic.RemoteKey;
        const keys = {
            [K.ARROW_UP]: [KEYS.UP, 'Up'],
            [K.ARROW_DOWN]: [KEYS.DOWN, 'Down'],
            [K.ARROW_LEFT]: [KEYS.LEFT, 'Left'],
            [K.ARROW_RIGHT]: [KEYS.RIGHT, 'Right'],
            [K.SELECT]: [KEYS.ENTER, 'Enter'],
            [K.BACK]: [KEYS.RETURN, 'Return'],
            [K.EXIT]: [KEYS.EXIT, 'Exit'],
            [K.INFORMATION]: [KEYS.DISPLAY, 'Display'],
            [K.REWIND]: [KEYS.REWIND, 'Rewind'],
            [K.FAST_FORWARD]: [KEYS.FAST_FORWARD, 'Fast forward']
        };
        if (value === K.PLAY_PAUSE) {
            // The television has separate Play and Pause keys: alternate
            this.playing = !this.playing;
            await this.sendKey(this.playing ? KEYS.PLAY : KEYS.PAUSE, this.playing ? 'Play' : 'Pause');
            return;
        }
        const key = keys[value];
        if (!key) {
            this.log.debug(`${this.label}: remote key ${value} has no equivalent`);
            return;
        }
        await this.sendKey(...key);
    }

    async sendKey(key, name) {
        this.refuseWhileOff(`remote key ${name}`);
        this.log.debug(`${this.label}: remote key ${name}`);
        await this.command(`remote key ${name}`, () => this.tv.remoteKey(key));
    }

    // --- Kept across restarts: names and visibility set in HomeKit, the MAC and
    // broadcast address, and what to restore after picture off ---

    store(change) {
        change?.(this.stored);
        try {
            writeStored(this.storageFile, this.stored);
        } catch (error) {
            this.log.warn(`${this.label}: could not save its settings: ${error.message}`);
        }
    }

    storeInput(source, change) {
        this.store(stored => {
            stored.inputs[source] = { ...stored.inputs[source], ...change };
        });
    }
}

module.exports = { BraviaTelevision };
