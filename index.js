const { BraviaTelevision } = require('./televisionAccessory.js');

const PLUGIN_NAME = 'homebridge-sony-bravia-hotel';
const PLATFORM_NAME = 'SonyBraviaHotel';

module.exports = (api) => {
    api.registerPlatform(PLATFORM_NAME, SonyBraviaHotelPlatform);
};

// Each configured television is published as an external accessory: HomeKit
// shows only one television per bridge, so a television is paired on its own,
// with the bridge's setup code. External accessories are not cached by
// Homebridge, so they are created anew at every start.
class SonyBraviaHotelPlatform {
    constructor(log, config, api) {
        this.log = log;
        this.config = config || {};
        this.api = api;
        this.televisions = [];

        api.on('didFinishLaunching', () => this.publishTelevisions());
        api.on('shutdown', () => this.televisions.forEach(television => television.stop()));
    }

    // Not used: external accessories are never restored from the cache
    configureAccessory() {}

    publishTelevisions() {
        const televisions = Array.isArray(this.config.televisions) ? this.config.televisions : [];
        if (!televisions.length) {
            this.log.warn('No televisions configured');
            return;
        }

        const seen = new Set();
        const accessories = [];
        for (const television of televisions) {
            if (!television || !television.host) {
                this.log.warn('A television without a host is left out');
                continue;
            }
            const id = `${television.host}:${television.port || 80}`;
            if (seen.has(id)) {
                this.log.warn(`Television ${id} is configured more than once, used once`);
                continue;
            }
            seen.add(id);

            const config = { ...television, name: television.name || `Sony ${television.host}` };
            const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${id}`);
            const accessory = new this.api.platformAccessory(config.name, uuid, this.api.hap.Categories.TELEVISION);
            this.televisions.push(new BraviaTelevision(this, accessory, config));
            accessories.push(accessory);
            this.log.info(`Publishing ${config.name} (${id}) as a television accessory`);
        }

        if (accessories.length) this.api.publishExternalAccessories(PLUGIN_NAME, accessories);
    }
}
