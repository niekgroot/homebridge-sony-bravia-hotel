#!/usr/bin/env node
// Checks the connection to a television with the plugin's own client.
//
//   BRAVIA_PSK=key node bravia-cli.js [--debug] HOST[:PORT] COMMAND [VALUE...]
//
// Commands: status, info, inputs, power on|off, picture on|off, volume
// 0-100|up|down, mute on|off, input SOURCE (e.g. HDMI1), key KEY (e.g. HOME),
// wake MAC [ADDRESS...]

const { Bravia, INPUT_SOURCES, KEYS, PICTURE_OFF } = require('./Bravia.js');
const { wake } = require('./WakeOnLan.js');

const args = process.argv.slice(2);
let debug = false;
while (args[0] && args[0].startsWith('--')) {
    const option = args.shift();
    if (option === '--debug') debug = true;
    else fail(`Unknown option ${option}`);
}
const [target, command, value, ...rest] = args;
const match = /^([^:]+)(?::(\d+))?$/.exec(target || '');
if (!match || !command) fail('Usage: BRAVIA_PSK=key node bravia-cli.js [--debug] HOST[:PORT] COMMAND [VALUE...]');

const log = { debug: message => { if (debug) console.error(message); } };
const tv = new Bravia({ host: match[1], port: Number(match[2] || 80), psk: process.env.BRAVIA_PSK, log });
const onOff = () => {
    if (value !== 'on' && value !== 'off') fail(`${command} needs on or off`);
    return value === 'on';
};

const commands = {
    async status() {
        const { keyError, ...status } = await tv.getStatus();
        if (keyError) throw keyError;
        return status;
    },
    async info() {
        return { ...await tv.getInformation(), network: await tv.getNetwork() };
    },
    inputs: () => tv.getInputs(),
    power: () => tv.setPower(onOff()),
    picture: () => tv.setPowerSavingMode(onOff() ? 'off' : PICTURE_OFF),
    mute: () => tv.setMute(onOff()),
    volume() {
        if (value === 'up' || value === 'down') return tv.volumeStep(value === 'up');
        const volume = Number(value);
        if (value === undefined || !Number.isInteger(volume) || volume < 0 || volume > 100) fail('volume needs 0-100, up or down');
        return tv.setVolume(volume);
    },
    input() {
        const source = INPUT_SOURCES[String(value).toUpperCase()];
        if (!source) fail(`input needs one of ${Object.keys(INPUT_SOURCES).join(', ')}`);
        return tv.setInput(source.uri);
    },
    key() {
        const key = KEYS[String(value).toUpperCase()];
        if (!key) fail(`key needs one of ${Object.keys(KEYS).join(', ')}`);
        return tv.remoteKey(key);
    },
    wake: () => wake(value, rest.length ? rest : ['255.255.255.255', match[1]])
};

if (!Object.hasOwn(commands, command)) fail(`Unknown command ${command}: use ${Object.keys(commands).join(', ')}`);
Promise.resolve()
    .then(() => commands[command]())
    .then(result => console.log(result === undefined ? 'OK' : result))
    .catch(error => {
        console.error(`Error: ${error.message}`);
        process.exitCode = 1;
    });

function fail(message) {
    console.error(message);
    process.exit(2);
}
