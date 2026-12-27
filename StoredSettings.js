// What is kept per television, by address, in sony-bravia-hotel/ in the
// Homebridge storage folder: names and visibility set in the Home app, what
// Wake-on-LAN needs (mac, broadcast), and what to restore after picture off.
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

// Take over the MAC address and network the television reports: network from
// getNetwork, systemMac from getInformation. Returns whether anything changed.
// A network it does not report does not erase the one known for the same MAC.
function learnWake(stored, network, systemMac) {
    const mac = parseMac(network.mac) ? network.mac : systemMac;
    if (!parseMac(mac)) return false;
    const same = parseMac(mac) === parseMac(stored.mac);
    const broadcast = broadcastAddress(network.address, network.netmask) ?? (same ? stored.broadcast : undefined);
    if (same && broadcast === stored.broadcast) return false;
    Object.assign(stored, { mac, broadcast });
    return true;
}

module.exports = { storedFile, readStored, writeStored, learnWake };
