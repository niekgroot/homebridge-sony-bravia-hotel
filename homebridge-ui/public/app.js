// Custom settings page. Changes are passed to the Homebridge settings window with
// updatePluginConfig(); its Save button writes them to the config. Testing a
// television only reads from it, and fills in its MAC address and model (see ../server.js).
const PLATFORM_NAME = 'SonyBraviaHotel';
const DEFAULT_NAME = 'Sony Bravia Hotel'; // shown as the log prefix
const DEFAULTS = { port: 80, pollInterval: 10, timeout: 5 };

const container = document.getElementById('televisions');
const pageStatus = document.getElementById('page-status');
const addTelevisionButton = document.getElementById('add-television');

let configs = null;  // all platform configs of this plugin, as loaded
let sources = [];    // [{ source, label }] in the order to offer them
let interfaces = []; // [{ name, address }] of the server, for Wake-on-LAN
let televisions = [];   // televisions being edited, see fromConfig
let nextKey = 0;     // keeps each television's test result with it when others are removed

function element(tag, properties = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(properties)) {
        if (key.includes('-')) node.setAttribute(key, value);
        else node[key] = value;
    }
    for (const child of children) if (child) node.append(child);
    return node;
}

function sourceLabel(source) {
    return sources.find(entry => entry.source === source)?.label ?? source;
}

function setPageStatus(message, kind = '') {
    pageStatus.textContent = message;
    pageStatus.className = `mb-2 ${kind === 'error' ? 'text-danger' : 'note'}`;
}

// --- Config <-> editing state ---

function fromConfig(config = {}) {
    const text = value => (value === undefined || value === null ? '' : String(value));
    return {
        key: nextKey++,
        name: text(config.name),
        host: text(config.host),
        port: text(config.port ?? DEFAULTS.port),
        psk: text(config.psk),
        offMode: config.offMode === 'pictureOff' ? 'pictureOff' : 'standby',
        mac: text(config.mac),
        wakeInterface: text(config.wakeInterface),
        model: text(config.model),
        pollInterval: text(config.pollInterval ?? DEFAULTS.pollInterval),
        timeout: text(config.timeout ?? DEFAULTS.timeout),
        inputs: (Array.isArray(config.inputs) ? config.inputs : []).map(input => ({
            name: text(input?.name),
            source: text(input?.source).toUpperCase()
        })),
        test: null // { state: 'testing' | 'ok' | 'error', result | message }
    };
}

function toInteger(value, fallback) {
    const number = Number(String(value).trim());
    return String(value).trim() !== '' && Number.isInteger(number) ? number : fallback;
}

// The config of a television; defaults are left out. Null if it cannot be saved.
function toConfig(television) {
    const name = television.name.trim();
    const host = television.host.trim();
    if (!name || !host) return null;

    const config = { name, host };
    const port = toInteger(television.port, DEFAULTS.port);
    if (port !== DEFAULTS.port) config.port = port;
    if (television.psk) config.psk = television.psk;
    config.offMode = television.offMode;
    if (television.mac.trim()) config.mac = television.mac.trim();
    if (television.wakeInterface) config.wakeInterface = television.wakeInterface;
    if (television.model.trim()) config.model = television.model.trim();
    const pollInterval = toInteger(television.pollInterval, DEFAULTS.pollInterval);
    if (pollInterval !== DEFAULTS.pollInterval) config.pollInterval = pollInterval;
    const timeout = toInteger(television.timeout, DEFAULTS.timeout);
    if (timeout !== DEFAULTS.timeout) config.timeout = timeout;

    const inputs = television.inputs
        .filter(input => input.source)
        .map(input => ({ name: input.name.trim() || sourceLabel(input.source), source: input.source }));
    if (inputs.length) config.inputs = inputs;
    return config;
}

function identity(television) {
    return `${television.host.trim().toLowerCase()}:${toInteger(television.port, DEFAULTS.port)}`;
}

// What is wrong with a television, as shown below it
function problems(television) {
    const list = [];
    if (!television.name.trim() || !television.host.trim()) {
        list.push('Enter a name and an IP address or hostname; until then this television is not saved.');
    }
    const port = Number(television.port);
    if (television.port.trim() && !(Number.isInteger(port) && port >= 1 && port <= 65535)) list.push('The port must be 1 to 65535.');
    if (!television.psk) list.push('Enter the pre-shared key set on the television.');
    if (television.mac.trim() && !/^([0-9a-f]{2}[:.-]?){5}[0-9a-f]{2}$/i.test(television.mac.trim())) list.push('The MAC address must be 12 hexadecimal digits, such as 00:11:22:33:44:55.');
    const poll = Number(television.pollInterval);
    if (television.pollInterval.trim() && !(poll >= 2 && poll <= 300)) list.push('The poll interval must be 2 to 300 seconds.');
    const timeout = Number(television.timeout);
    if (television.timeout.trim() && !(timeout >= 1 && timeout <= 30)) list.push('The timeout must be 1 to 30 seconds.');

    const seen = new Set();
    for (const input of television.inputs) {
        if (!input.source) continue;
        if (seen.has(input.source)) list.push(`${sourceLabel(input.source)} is chosen more than once: it is shown once.`);
        seen.add(input.source);
    }
    if (television.host.trim() && televisions.some(other => other !== television && identity(other) === identity(television))) {
        list.push('Another television has the same address and port: only the first is used.');
    }
    return list;
}

async function updateConfig() {
    if (!configs) return;
    let config = configs.find(entry => entry.platform === PLATFORM_NAME);
    if (!config) {
        config = { platform: PLATFORM_NAME, name: DEFAULT_NAME };
        configs.push(config);
    }
    if (!config.name) config.name = DEFAULT_NAME;
    config.televisions = televisions.map(toConfig).filter(Boolean);

    try {
        await homebridge.updatePluginConfig(configs);
    } catch (error) {
        setPageStatus(`Could not update the configuration: ${error.message}`, 'error');
    }
}

// After a change to a field: pass it on and refresh the television's notes,
// without re-rendering (which would move the focus).
function edited(television) {
    renderProblems(television);
    updateConfig();
}

// After a change to the list of televisions or inputs
function changed() {
    render();
    updateConfig();
}

// --- Rendering ---

const problemNodes = new Map(); // television key -> its notes element
const testNodes = new Map();    // television key -> { button, status, inputs } to update after a test

function renderProblems(television) {
    const node = problemNodes.get(television.key);
    if (!node) return;
    node.replaceChildren(...problems(television).map(text =>
        element('div', { className: 'note text-warning', textContent: text })));
}

function field(television, key, label, { type = 'text', placeholder = '', note = '', width = '' } = {}) {
    const id = `television-${television.key}-${key}`;
    const input = element('input', {
        className: 'form-control', id, type, value: television[key], placeholder, autocomplete: 'off'
    });
    input.addEventListener('input', () => {
        television[key] = input.value;
        edited(television);
    });
    return element('div', { className: `mb-2 ${width}` }, [
        element('label', { className: 'form-label', htmlFor: id, textContent: label }),
        input,
        note ? element('div', { className: 'note mt-1', textContent: note }) : null
    ]);
}

// The server's network interface to send Wake-on-LAN from
function interfaceField(television) {
    const id = `television-${television.key}-wakeInterface`;
    const labels = new Map([['', 'All interfaces']]);
    // Saved by name, as the address may change; an interface can have several
    for (const { name } of interfaces) {
        labels.set(name, `${name} (${interfaces.filter(entry => entry.name === name).map(entry => entry.address).join(', ')})`);
    }
    if (!labels.has(television.wakeInterface)) labels.set(television.wakeInterface, `${television.wakeInterface} (not found: all are used)`);
    const select = element('select', { className: 'form-select', id }, [...labels].map(([value, textContent]) =>
        element('option', { value, textContent })));
    select.value = television.wakeInterface;
    select.addEventListener('change', () => {
        television.wakeInterface = select.value;
        edited(television);
    });
    return element('div', { className: 'mb-2 col-sm-4' }, [
        element('label', { className: 'form-label', htmlFor: id, textContent: 'Wake-on-LAN interface' }),
        select,
        element('div', { className: 'note mt-1', textContent: 'The Homebridge server\'s, on the television\'s network.' })
    ]);
}

// Fill in what is known of a television where its fields are empty, or replace
// what they have
function fillIn(television, known, replace = false) {
    for (const key of ['mac', 'model']) {
        if (!known[key] || (television[key].trim() && !replace)) continue;
        television[key] = known[key];
        const input = document.getElementById(`television-${television.key}-${key}`);
        if (input) input.value = known[key];
    }
}

function testStatus(television) {
    const test = television.test;
    if (!test) return element('div', { className: 'note mt-1', textContent: 'Not tested yet.' });
    if (test.state === 'testing') return element('div', { className: 'note mt-1', textContent: 'Testing…' });
    if (test.state === 'error') return element('div', { className: 'text-danger mt-1', textContent: `Failed: ${test.message}` });

    const r = test.result;
    const problem = (className, textContent) => element('div', { className: `${className} mt-1`, textContent });
    if (!r.power && !(television.mac.trim() && television.model.trim() && television.inputs.length)) {
        return problem('text-warning', 'Connected, but in standby. Turn the television on and test again to fill in all its details.');
    }
    if (!television.mac.trim()) {
        return problem('text-danger', 'Connected, but the MAC address could not be read. Enter it under Advanced.');
    }
    const parts = [r.power ? (r.panelOff ? 'on with its picture off' : 'on') : 'in standby'];
    if (r.inputLabel) parts.push(`input ${r.inputLabel}`);
    if (r.volume !== null) parts.push(`volume ${r.volume}${r.mute ? ', muted' : ''}`);
    // A television in standby may not list its inputs
    const kept = test.configure && !r.inputs.length ? ' It did not list its inputs, so those below are kept: turn it on and try again to replace them.' : '';
    return element('div', { className: 'text-success mt-1', textContent: `OK: ${r.model || 'connected'}. Now ${parts.join(', ')}.${kept}` });
}

function renderInputs(television) {
    const box = element('div', { className: 'mb-2' }, [
        element('div', { className: 'form-label', textContent: 'Inputs' }),
        element('div', {
            className: 'note mb-2',
            textContent: 'Shown in this order. Rename them, or remove those you do not want.'
        })
    ]);

    television.inputs.forEach((input, index) => {
        const nameInput = element('input', {
            className: 'form-control name', type: 'text', value: input.name,
            placeholder: input.source ? sourceLabel(input.source) : 'Name', 'aria-label': 'Input name'
        });
        nameInput.addEventListener('input', () => {
            input.name = nameInput.value;
            edited(television);
        });

        const select = element('select', { className: 'form-select source', 'aria-label': 'Input source' });
        select.append(element('option', { value: '', textContent: 'Choose a source…' }));
        for (const entry of sources) {
            select.append(element('option', { value: entry.source, textContent: `${entry.label} (${entry.source})` }));
        }
        select.value = input.source;
        select.addEventListener('change', () => {
            // A name that was the old source's label follows the new source
            if (!input.name.trim() || input.name === sourceLabel(input.source)) input.name = sourceLabel(select.value);
            input.source = select.value;
            changed();
        });

        const button = (text, title, action, disabled = false) => {
            const node = element('button', {
                className: 'btn btn-sm btn-outline-secondary', type: 'button', textContent: text, title, disabled
            });
            node.setAttribute('aria-label', title);
            node.addEventListener('click', action);
            return node;
        };
        const move = offset => () => {
            const [moved] = television.inputs.splice(index, 1);
            television.inputs.splice(index + offset, 0, moved);
            changed();
        };

        box.append(element('div', { className: 'input-row' }, [
            nameInput,
            select,
            button('↑', 'Move up', move(-1), index === 0),
            button('↓', 'Move down', move(1), index === television.inputs.length - 1),
            button('✕', 'Remove input', () => {
                television.inputs.splice(index, 1);
                changed();
            })
        ]));
    });

    if (!television.inputs.length) {
        box.append(element('div', { className: 'note mb-2', textContent: 'No inputs yet: Test and configure adds them. Without any, HDMI 1 and HDMI 2 are shown.' }));
    }

    const buttons = element('div', { className: 'd-flex flex-wrap gap-2' });
    const addButton = element('button', { className: 'btn btn-sm btn-outline-primary', type: 'button', textContent: 'Add input' });
    addButton.addEventListener('click', () => {
        television.inputs.push({ name: '', source: '' });
        changed();
    });
    buttons.append(addButton);

    // The inputs the television has, from the test, that are not listed yet
    const reported = television.test?.state === 'ok' ? television.test.result.inputs : [];
    for (const { source, title } of reported) {
        if (television.inputs.some(input => input.source === source)) continue;
        const addReported = element('button', {
            className: 'btn btn-sm btn-outline-success', type: 'button', textContent: `Add ${title}`
        });
        addReported.addEventListener('click', () => {
            television.inputs.push({ name: sourceLabel(source), source });
            changed();
        });
        buttons.append(addReported);
    }
    box.append(buttons);
    return box;
}

function renderTelevision(television, index) {
    const body = element('div', { className: 'card-body' });

    body.append(field(television, 'name', 'Name', { placeholder: 'Living Room TV' }));

    // Address with its Test button
    const hostId = `television-${television.key}-host`;
    const hostInput = element('input', {
        className: 'form-control', id: hostId, type: 'text', value: television.host, autocomplete: 'off', placeholder: '192.168.1.50'
    });
    hostInput.addEventListener('input', () => {
        television.host = hostInput.value;
        edited(television);
    });
    const testButton = element('button', {
        className: 'btn btn-secondary', type: 'button', textContent: 'Test and configure', disabled: television.test?.state === 'testing'
    });
    testButton.addEventListener('click', () => testTelevision(television, true));
    const status = element('div', { role: 'status', 'aria-live': 'polite' }, [testStatus(television)]);
    body.append(element('div', { className: 'mb-2' }, [
        element('label', { className: 'form-label', htmlFor: hostId, textContent: 'IP address or hostname' }),
        element('div', { className: 'input-group' }, [hostInput, testButton]),
        element('div', {
            className: 'note mt-1',
            textContent: 'Test and configure replaces the model, MAC address and inputs below with the television\'s own. Nothing is kept until you save.'
        }),
        status
    ]));

    body.append(field(television, 'psk', 'Pre-shared key', { note: 'As set on the television, under IP Control.' }));

    const offId = `television-${television.key}-offMode`;
    const offSelect = element('select', { className: 'form-select', id: offId }, [
        element('option', { value: 'standby', textContent: 'Standby' }),
        element('option', { value: 'pictureOff', textContent: 'Picture off and muted' })
    ]);
    offSelect.value = television.offMode;
    offSelect.addEventListener('change', () => {
        television.offMode = offSelect.value;
        edited(television);
    });
    body.append(element('div', { className: 'mb-2' }, [
        element('label', { className: 'form-label', htmlFor: offId, textContent: 'When turned off' }),
        offSelect,
        element('div', {
            className: 'note mt-1',
            textContent: 'In standby the television may leave the network, and is turned on with Wake-on-LAN. With its picture off ' +
                'it stays on and reachable, and uses more power than in standby.'
        })
    ]));

    const inputs = element('div', {}, [renderInputs(television)]);
    testNodes.set(television.key, { button: testButton, status, inputs });
    body.append(inputs);

    body.append(element('details', { className: 'mb-2' }, [
        element('summary', { textContent: 'Advanced' }),
        element('div', { className: 'row mt-2' }, [
            field(television, 'model', 'Model', { width: 'col-sm-4', note: 'Shown in HomeKit. Set by Test and configure.' }),
            field(television, 'mac', 'MAC address', { width: 'col-sm-4', note: 'For Wake-on-LAN. Set by Test and configure.' }),
            interfaceField(television),
            field(television, 'port', 'Port', { type: 'number', width: 'col-sm-4', note: 'HTTP, normally 80.' }),
            field(television, 'pollInterval', 'Poll interval (seconds)', { type: 'number', width: 'col-sm-4' }),
            field(television, 'timeout', 'Response timeout (seconds)', { type: 'number', width: 'col-sm-4' })
        ])
    ]));

    const notes = element('div', { className: 'mb-2' });
    problemNodes.set(television.key, notes);
    body.append(notes);

    const removeButton = element('button', { className: 'btn btn-sm btn-outline-danger', type: 'button', textContent: 'Remove television' });
    removeButton.addEventListener('click', () => {
        televisions.splice(index, 1);
        changed();
    });
    body.append(removeButton);

    return element('div', { className: 'card mb-3' }, [body]);
}

// Show a television's test state, without re-rendering the page (which would move
// the focus from a field being edited)
function renderTest(television) {
    const nodes = testNodes.get(television.key);
    if (!nodes) return;
    nodes.button.disabled = television.test?.state === 'testing';
    nodes.status.replaceChildren(testStatus(television));
    nodes.inputs.replaceChildren(renderInputs(television)); // offers the current input
}

function render() {
    problemNodes.clear();
    testNodes.clear();
    container.replaceChildren(...televisions.map(renderTelevision));
    televisions.forEach(renderProblems);
    if (!televisions.length) {
        container.append(element('p', { className: 'note', textContent: 'No televisions yet: add one.' }));
    }
}

// --- Testing (read-only) ---

// configure: replace the model, MAC address and inputs, instead of filling in empty ones
async function testTelevision(television, configure = false) {
    if (!television.host.trim()) {
        television.test = { state: 'error', message: 'enter an IP address or hostname first.' };
        renderTest(television);
        return;
    }
    television.test = { state: 'testing' };
    renderTest(television);
    try {
        const result = await homebridge.request('/test', {
            host: television.host.trim(),
            port: toInteger(television.port, DEFAULTS.port),
            psk: television.psk
        });
        television.test = { state: 'ok', result, configure };
        fillIn(television, result, configure);
        if (result.inputs.length && (configure || !television.inputs.length)) {
            television.inputs = result.inputs.map(({ source }) => ({ name: sourceLabel(source), source }));
        }
        edited(television);
    } catch (error) {
        television.test = { state: 'error', message: error.message };
    }
    renderTest(television);
}

// --- Start ---

async function load() {
    try {
        [configs, sources, interfaces] = await Promise.all([
            homebridge.getPluginConfig(), homebridge.request('/sources'), homebridge.request('/interfaces')
        ]);
        const config = configs.find(entry => entry.platform === PLATFORM_NAME);
        televisions = (Array.isArray(config?.televisions) ? config.televisions : []).map(fromConfig);
        const before = JSON.stringify(televisions);
        await Promise.all(televisions.filter(television => television.host.trim()).map(async television => {
            const address = { host: television.host.trim(), port: toInteger(television.port, DEFAULTS.port) };
            fillIn(television, await homebridge.request('/known', address).catch(() => ({})));
        }));
        render();
        if (JSON.stringify(televisions) !== before) updateConfig();
        return true;
    } catch (error) {
        setPageStatus(`Could not load the plugin configuration: ${error.message}`, 'error');
        addTelevisionButton.disabled = true;
        return false;
    }
}

addTelevisionButton.addEventListener('click', () => {
    const television = fromConfig({});
    televisions.push(television);
    changed();
    document.getElementById(`television-${television.key}-name`)?.focus();
});

// Test the configured televisions straight away (read-only), one at a time.
// This keeps the details and inputs that are set.
load().then(async loaded => {
    if (!loaded) return;
    for (const television of [...televisions]) {
        if (television.host.trim()) await testTelevision(television);
    }
});
