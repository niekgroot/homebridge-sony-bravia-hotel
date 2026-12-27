// What is kept per television, by address, in sony-bravia-hotel/ in the
// Homebridge storage folder: names and visibility set in the Home app, the
// model, what Wake-on-LAN needs (mac, broadcast), and what to restore after picture off.
// Used by the plugin and by the Test button of the settings page.

const fs = require('fs');
const path = require('path');
const { parseMac, broadcastAddress } = require('./WakeOnLan.js');

function storedFile(storagePath, host, port) {
    return path.join(storagePath, 'sony-bravia-hotel', `${host.replace(/[^A-Za-z0-9.-]/g, '_')}-${port || 80}.json`);
}

function readStored(file) {
    try {
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        return { ...stored, inputs: stored.inputs || {} };
    } catch {
        return { inputs: {} };
    }
}

function writeStored(file, stored) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(stored, null, 2));
}

// Take over what the television reports: network from getNetwork, model and mac
// from getInformation. Returns whether anything changed. What it does not report
// does not erase what is known, except the network of another MAC address.
function learn(stored, network, { model, mac: systemMac }) {
    const before = JSON.stringify(stored);
    if (model) stored.model = model;
    const mac = parseMac(network.mac) ? network.mac : systemMac;
    if (parseMac(mac)) {
        const known = parseMac(mac) === parseMac(stored.mac) ? stored.broadcast : undefined;
        stored.broadcast = broadcastAddress(network.address, network.netmask) ?? known;
        stored.mac = mac;
    }
    return JSON.stringify(stored) !== before;
}

module.exports = { storedFile, readStored, writeStored, learn };
