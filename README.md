# homebridge-sony-bravia-hotel

## Homebridge plugin

This plugin connects Homebridge to Sony BRAVIA televisions in hotel mode, through their REST API over the network. Each television appears in HomeKit as a television.

With it, you can control the television from the Apple Home app, the Remote in Control Center, Siri and HomeKit automations:

- Turn the television on and off, with a choice of what off is: [standby, or picture off](#standby-or-picture-off).
- Choose its input source.
- Set its volume and mute it, and use the Remote's volume buttons.
- Navigate its menus with the Remote (arrows, select, back, info, play/pause) and open its home menu with **View TV Settings**.
- See changes made on the television itself or with its remote.

It was tested with a KD-65X7000G and a KDL-42W800B. These support fewer methods than Sony [documents](https://pro-bravia.sony.net/remote-display-control/rest-api/reference/) for its professional displays, and other models may differ.

### Protocol

The plugin uses:

- Sony's **BRAVIA REST API**: JSON over HTTP on port 80 (`/sony/system`, `/sony/audio`, `/sony/avContent`), with the pre-shared key in the `X-Auth-PSK` header. This is used for power, picture, volume, mute, inputs and status.
- **IRCC-IP**: remote control codes, sent over HTTP to `/sony/IRCC` with the same key. This is used for the Remote's keys.
- **Wake-on-LAN**: to turn on a television in standby.

It does **not** use **Simple IP Control**, Sony's separate protocol on TCP port 20060. Turning that on is not needed, and is not enough for this plugin. Pairing with a PIN code is not supported either: only a pre-shared key.

HTTP is not encrypted, so the key can be read on the network. Do not use a password you use elsewhere.

### Television setup

These settings are needed. Menu names vary by model:

| Setting on the television | Value | Without it |
|---|---|---|
| **IP Control** → **Authentication** | An option that includes **Pre-Shared Key** | The television refuses the plugin |
| **IP Control** → **Pre-Shared Key** | A key of your choice, the same as in the plugin | The log says that the television refused the key; only on or standby can be read |
| **Remote Start** | On | The television may turn off but not on again: a KD-65X7000G did not respond to Wake-on-LAN without it |
| IP address | Fixed, or reserved in the DHCP server | The plugin loses the television when its address changes |

#### First-time setup

1. Turn the television **on**.
2. In the plugin's settings, enter its address and key, and press **Test and configure**. It should show the model and current input, add its inputs, and fill in the model and MAC address under **Advanced**; the MAC address is needed to wake the television. Remove the inputs you do not want. If it shows an error in red, turn the television on and try again, or enter the MAC address yourself.
3. Save, and restart Homebridge.
4. [Add the television to the Home app](#adding-the-television-to-the-home-app).
5. Check that it wakes, which the test cannot: turn it off from the Home app, wait two minutes, and turn it on again. If it stays off, check **Remote Start**.

#### Hotel mode

The plugin is made for televisions in hotel mode, where these settings are under **Home** → **Settings** → **Hotel Mode**. It does not check the mode, only that the API answers and accepts the key; normal mode was not tested. Press these buttons one after the other on the television's own remote:

| To | Television is | Buttons |
|---|---|---|
| Enter hotel mode | Off | **i+**, **Mute**, **Vol+**, **Power** |
| Open the hotel mode settings, when in hotel mode | On | **i+**, **Mute**, **Vol+**, **Home** |
| Return to normal mode | Off | **i+**, **Mute**, **Vol-**, **Power** |

### Standby or picture off

A television in standby may leave the network (a KD-65X7000G did within 6 seconds, came back by itself for about 12 seconds after a minute, and then left again). While it is back, it can report that it is on, so the plugin keeps showing it as off unless it stays. Turning it on with its own remote within 2 minutes of it leaving the network is therefore shown about 30 seconds late; turning it on from HomeKit is shown at once. Off the network, it cannot be asked for its state, and only Wake-on-LAN can turn it on. A KDL-42W800B stays on the network for some minutes, but refuses to be turned on over the REST API ("power on not supported"): the plugin wakes it with Wake-on-LAN too. It woke in about 2 seconds then, and in 25 seconds after it had left the network. **When turned off** (`offMode`) chooses what turning off from HomeKit does:

| | `standby` (default) | `pictureOff` |
|---|---|---|
| Turning off | The television's own standby | The panel is turned off (the power saving mode "picture off") and the sound muted; the television stays on |
| Turning on | Power on, or Wake-on-LAN if it does not answer or refuses | The previous power saving mode and sound are restored |
| State while off | Shown as off when it reports standby or does not answer | Reported by the television, which stays on the network |
| Power use while off | Standby | More than standby, as only the panel is off |
| Connected devices | See the television turn off | See a television that is on: they may keep playing |

In both modes a television with its picture off is shown as off, one that does not answer is shown as off, and turning on works from either. So with `pictureOff`, a television put in standby with its own remote is still woken with Wake-on-LAN. If the picture is turned on with the television's remote, the plugin restores the sound at its next poll.

### Wake-on-LAN across networks

Waking needs the television's MAC address. **Test and configure** sets it, and saves the television's network, so the television must be on the first time. After replacing the television, or changing it between Wi-Fi and cable, press it again, as the address will be different.

The plugin sends magic packets over UDP port 9. Where to depends on the **Wake-on-LAN interface** (`wakeInterface`):

| Sent to | All interfaces (default) | One interface |
|---|---|---|
| **Broadcast** address of the server's interfaces | Every interface | Only that interface |
| **Broadcast** address of the television's network (directed broadcast) | Yes | Only if it is that interface's network |
| The **television's own IP address** (unicast) | Yes | No |

- **Interface broadcasts** reach a television on a network the server is directly on.
- **The directed broadcast** reaches a television on another network, only if the router forwards directed broadcasts, which is usually off.
- **The unicast packet** also reaches a television on another network. A sleeping television does not use its IP address, but the packet is delivered to its MAC address, which its network adapter still listens to. This works only while something still knows which MAC address belongs to the IP address: the server or router, for some time after the television leaves the network, or a Wi-Fi access point that answers ARP for it. A static ARP entry for the television, on the router or, on the same network, on the server, keeps it known.

An interface is saved by name, so it keeps working when the server's IP address changes. In a Docker container without host networking, broadcasts do not leave the container's network.

A television on **Wi-Fi** may wake less reliably than one on cable, as it must stay connected to the access point while it sleeps. In tests, a KD-65X7000G on cable woke in 1 second after a long standby, while a KD-43X7000F and a KDL-42W800B on Wi-Fi woke after about half an hour or less in standby, but not after 13 hours or more. Use a cable where possible, or the [picture off](#standby-or-picture-off) mode, which needs no waking.

### Configuration

Configure the plugin in the Homebridge Config UI. Its settings page has a card per television, with:

- **Name**, **IP address or hostname**, **Pre-shared key** and **When turned off**.
- **Test and configure**, which reads the television's status, model, MAC address and inputs, and shows them or the error. It then sets the model, MAC address and inputs to what the television reports, **replacing your own changes to them**: use it for the first setup, or to start again. What the television does not report, as in standby or when the test fails, is kept. It never turns the television on or changes it. The page also tests each television when it opens; that only fills in what is empty.
- **Inputs**: a name and a source each, in the order HomeKit shows them. **Test and configure** adds all the television has: remove those you do not want. Inputs it found that are not in the list are shown in green, to add with one click.
- **Advanced**: MAC address, Wake-on-LAN interface, port, model, poll interval and response timeout.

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
| `mac` | as reported | MAC address, for Wake-on-LAN. Set by **Test and configure**. |
| `wakeInterface` | all | Name of the server's network interface to broadcast Wake-on-LAN on, such as `eth0`. All also sends it to the television's own address; see [above](#wake-on-lan-across-networks). |
| `port` | `80` | Port of the REST API. |
| `model` | as reported | Model shown in HomeKit. Set by **Test and configure**. |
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
| Back on the network within 2 minutes of leaving it, and reporting on | Shown as off until it has kept answering for 30 seconds. See [Standby or picture off](#standby-or-picture-off). |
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
- `StoredSettings.js`: what is kept per television in the Homebridge storage folder.
- `bravia-cli.js`: command-line connection check.
- `homebridge-ui/`: the settings page (`public/`) and its server (`server.js`), which runs the test.
- `config.schema.json`: the configuration schema.
