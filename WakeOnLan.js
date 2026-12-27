// Wake-on-LAN: sends magic packets (6 x 0xFF, then the MAC address 16 times)
// over UDP.

const dgram = require('dgram');
const net = require('net');
const os = require('os');

const PORT = 9;

// A MAC address as 12 lower case hex digits, or undefined if it is not valid
function parseMac(mac) {
    const digits = String(mac ?? '').replace(/[:.\-\s]/g, '').toLowerCase();
    return /^[0-9a-f]{12}$/.test(digits) && !/^0+$/.test(digits) ? digits : undefined;
}

function magicPacket(mac) {
    const digits = parseMac(mac);
    if (!digits) throw new Error(`Not a MAC address: ${mac}`);
    return Buffer.concat([Buffer.alloc(6, 0xFF), ...Array(16).fill(Buffer.from(digits, 'hex'))]);
}

// The broadcast address of the network an address is in
function broadcastAddress(address, netmask) {
    if (net.isIPv4(address) === false || net.isIPv4(netmask) === false) return undefined;
    const mask = netmask.split('.').map(Number);
    return address.split('.').map((part, index) => (Number(part) & mask[index]) | (~mask[index] & 0xFF)).join('.');
}

// This server's network interfaces that can broadcast: [{ name, address, broadcast }]
function wakeInterfaces() {
    return Object.entries(os.networkInterfaces()).flatMap(([name, entries]) => entries
        .filter(entry => entry.family === 'IPv4' && !entry.internal)
        .map(({ address, netmask }) => ({ name, address, broadcast: broadcastAddress(address, netmask) }))
        .filter(({ address, broadcast }) => broadcast !== address));
}

// Send one magic packet to each address. Fails only if none could be sent.
async function wake(mac, addresses) {
    const packet = magicPacket(mac);
    const socket = dgram.createSocket('udp4');
    try {
        await new Promise((resolve, reject) => {
            socket.once('error', reject);
            socket.bind(0, resolve);
        });
        socket.on('error', () => undefined);
        socket.setBroadcast(true);
        const results = await Promise.allSettled(addresses.map(address => new Promise((resolve, reject) => {
            socket.send(packet, PORT, address, error => (error ? reject(error) : resolve()));
        })));
        if (results.every(result => result.status === 'rejected')) {
            throw results[0]?.reason ?? new Error('No address to send the magic packet to');
        }
    } finally {
        socket.close();
    }
}

module.exports = { wake, magicPacket, parseMac, broadcastAddress, wakeInterfaces };
