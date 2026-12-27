# homebridge-sony-bravia-hotel

## Homebridge plugin

This plugin connects Homebridge to Sony BRAVIA televisions in hotel mode, through their REST API over the network. Each television appears in HomeKit as a television.

With it, you can control the television from the Apple Home app, the Remote in Control Center, Siri and HomeKit automations:

- Turn the television on and off, with a choice of what off is: [standby, or picture off](#standby-or-picture-off).
- Choose its input source.
- Set its volume and mute it, and use the Remote's volume buttons.
- Navigate its menus with the Remote (arrows, select, back, info, play/pause) and open its home menu with **View TV Settings**.
- See changes made on the television itself or with its remote.

It is written for the API of a KD-65X7000G in hotel mode, which supports fewer methods than Sony [documents](https://pro-bravia.sony.net/remote-display-control/rest-api/reference/) for its professional displays. Other models may differ.

### Television setup

To turn on hotel mode, with the television off, press **i+**, **Mute**, **Vol+**, **Power** on its remote. Its settings are then under **Home** → **Settings** → **Hotel Mode**. (**i+**, **Mute**, **Vol-**, **Power** returns to normal mode.) Menu names vary by model:

- **IP Control**: turn on, with authentication by **Pre-Shared Key**, and set a key. Set the same key in the plugin.
- **Remote Start**: turn on, so the television can be turned on from standby over the network. In tests on a KD-65X7000G, Wake-on-LAN did not work without it; with it, the television answered 1 second after being woken, or 7 seconds when turned on again just after it was turned off.
- A fixed IP address for the television is recommended.

### Standby or picture off

A television in standby may leave the network (a KD-65X7000G did within 6 seconds, came back by itself for about 12 seconds after a minute, and then left again). Off the network, it cannot be asked for its state, and only Wake-on-LAN can turn it on. **When turned off** (`offMode`) chooses what turning off from HomeKit does:

| | `standby` (default) | `pictureOff` |
|---|---|---|
| Turning off | The television's own standby | The panel is turned off (the power saving mode "picture off") and the sound muted; the television stays on |
| Turning on | Wake-on-LAN if it does not answer, then power on | The previous power saving mode and sound are restored |
| State while off | Shown as off when it reports standby or does not answer | Reported by the television, which stays on the network |
| Power use while off | Standby | More than standby, as only the panel is off |
| Connected devices | See the television turn off | See a television that is on: they may keep playing |

In both modes a television with its picture off is shown as off, one that does not answer is shown as off, and turning on works from either. So with `pictureOff`, a television put in standby with its own remote is still woken with Wake-on-LAN. If the picture is turned on with the television's remote, the plugin restores the sound at its next poll.

### Wake-on-LAN across networks

The plugin reads the television's MAC address and network when it first reaches it, and keeps them, so the television must be on once while Homebridge runs (or set `mac`). It sends magic packets, UDP port 9, to:

- `255.255.255.255`: reaches a television on the Homebridge server's own network.
- The television network's broadcast address: reaches it on another network only if the router forwards directed broadcasts, which is usually off.
- The television's own address: reaches it on another network while the router still knows its MAC address. Routers forget it some time after the television leaves the network. A static ARP entry for the television on the router keeps this working.

Set `wakeAddress` to send them to one address instead. In a Docker container without host networking, broadcasts do not leave the container's network.

### Configuration

Configure the plugin in the Homebridge Config UI. Its settings page has a card per television, with:

- **Name**, **IP address or hostname**, **Pre-shared key** and **When turned off**.
- **Test**, which reads the television's status, model, MAC address and inputs, and shows them or the error. It only reads: it never turns the television on or changes it. The page tests each television when it opens.
- **Inputs**: a name and a source each, in the order HomeKit shows them. After a test, the inputs the television has can be added with one click.
- **Advanced**: MAC address, Wake-on-LAN address, port, model, poll interval and response timeout.

Notes below a television say what is wrong with it, such as a missing address or key, or a source chosen twice. A television without a name or address is not saved. Save with the settings window's Save button, then restart Homebridge for the plugin to use the changes.

In the Homebridge config, the settings are stored as:

```json
{
    "platform": "SonyBraviaHotel",
    "name": "Sony Bravia Hotel",
    "televisions": [
        {
            "name": "Living Room TV",
            "host": "192.168.1.50",
            "psk": "the key set on the television",
            "offMode": "standby",
            "inputs": [
                { "name": "Apple TV", "source": "HDMI1" },
                { "name": "Console", "source": "HDMI2" }
            ]
        }
    ]
}
```

| Option | Default | |
|---|---|---|
| `name` | `Sony <host>` | Name of the television in HomeKit. |
| `host` | | IP address or hostname of the television. |
| `psk` | | The pre-shared key set on the television. |
| `offMode` | `standby` | `standby` or `pictureOff`; see above. |
| `inputs` | HDMI 1, HDMI 2 | Inputs to show, each a `name` and a `source`. |
| `mac` | as reported | MAC address, for Wake-on-LAN. |
| `wakeAddress` | see above | Where to send magic packets. |
| `port` | `80` | Port of the REST API. |
| `model` | as reported | Model shown in HomeKit. |
| `pollInterval` | `10` | Seconds between status polls (2–300). |
| `timeout` | `5` | Seconds to wait for a reply. |

Sources: `HDMI1`–`HDMI4`, `COMPOSITE1`, `COMPOSITE2`, `COMPONENT1`, `SCART1`, `SCREEN_MIRRORING`. A source the television refuses is logged as an error.

### Adding the television to the Home app

HomeKit shows only one television per bridge, so each television is published as a separate accessory and not through the bridge. After restarting Homebridge, add it in the Home app with **Add Accessory** → **More options…**, and enter the Homebridge bridge's setup code (also shown in the log). Do this once per television.

The accessory's identity is its host and port: changing one of these makes it a new accessory, which has to be added again.

### Accessories and controls

- **Power**: HomeKit keeps showing the power set from HomeKit until the television reports it.
- **Inputs** are shown in the order configured. Choosing an input of a television that is off turns it on first, then selects the input, retrying while it is still starting. An input the television is on that is not configured is logged, and HomeKit keeps showing the last configured one.
- **Names and visibility** of the television and its inputs set in the Home app are kept across restarts, in `sony-bravia-hotel/` in the Homebridge storage folder.
- **Speaker**: volume (0–100) and mute. The Home app does not show volume; it is used by the Remote's volume buttons, Siri and automations.
- **Remote** keys are sent as remote control codes (IRCC). Play/Pause alternates between the television's separate Play and Pause keys.
- **View TV Settings** in the Home app opens the television's home menu.
- Volume, mute and remote keys are refused at once, and logged, while the television is waking or its picture is off.

### Timing

| | |
|---|---|
| Each reply | 5 seconds (`timeout`) |
| Status poll | Every 10 seconds (`pollInterval`); every 2 seconds while turning on or off |
| Shown as off when not answering | After two polls in a row without an answer |
| Waking | A magic packet and a try about every 3 seconds, for up to 2 minutes; then an error is logged. |
| Power shown in HomeKit | The power set from HomeKit, until the television reports it: up to 2 minutes for on, 30 seconds for off |
| Input while turning on | Retried 8 times, 2.5 seconds apart |
| Changes shown before a poll confirms them | Input 10 seconds, volume and mute 5 seconds |

### Checking the connection

`bravia-cli.js` sends single commands with the plugin's own client. The key is read from the `BRAVIA_PSK` environment variable:

```
export BRAVIA_PSK='the key set on the television'
node bravia-cli.js 192.168.1.50 status
node bravia-cli.js 192.168.1.50 info
node bravia-cli.js 192.168.1.50 inputs
node bravia-cli.js 192.168.1.50 input HDMI2
node bravia-cli.js 192.168.1.50 volume 25
node bravia-cli.js 192.168.1.50 picture off
node bravia-cli.js 192.168.1.50 power off
node bravia-cli.js 192.168.1.50 wake 00:11:22:33:44:55
node bravia-cli.js --debug 192.168.1.50 key HOME
```

Commands: `status`, `info`, `inputs`, `power on|off`, `picture on|off`, `volume 0-100|up|down`, `mute on|off`, `input SOURCE`, `key KEY`, `wake MAC [ADDRESS...]`. `--debug` shows the requests and replies, without the key.

### Files

- `index.js`: the platform; publishes a television accessory per configured television.
- `televisionAccessory.js`: the television, speaker and input services, polling, power and HomeKit handlers.
- `Bravia.js`: the client for the REST API and remote control codes.
- `WakeOnLan.js`: magic packets.
- `bravia-cli.js`: command-line connection check.
- `homebridge-ui/`: the settings page (`public/`) and its server (`server.js`), which runs the read-only test.
- `config.schema.json`: the configuration schema.
