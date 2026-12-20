const operations = {
  brightness: 'set_brightness', color_temperature: 'set_color_temperature',
  target_temperature: 'set_target_temperature', fan_speed: 'set_fan_speed',
  mode: 'set_hvac_mode', cover_position: 'set_cover_position',
};
const readings = new Set([
  'power', ...Object.keys(operations), 'temperature', 'relative-humidity', 'humidity',
  'battery-level', 'illumination', 'motion-state', 'contact-state', 'smoke-concentration',
  'gas-concentration', 'flooding-state', 'pm2.5-density', 'co2-density',
]);
export const fail = code => { throw Object.assign(new Error(code), { code }); };
const label = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 128) : '';
export const validId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);

function standalone(device) {
  return device?.control_topology === 'standalone' && !device.parent_device_id && device.channel_siid == null &&
    validId(device.device_id) && !/\.s\d+$/i.test(device.device_id) &&
    ![device.device_id, device.model, device.device_type].some(field => /group|scene|virtual/i.test(field));
}

export async function directory(session) {
  const { homes } = await session.call('list_homes', { refresh: true });
  const { devices } = await session.call('list_devices', { verbose: true });
  if (!Array.isArray(homes) || !Array.isArray(devices)) fail('MIJIA_UNAVAILABLE');
  const known = homes.filter(h => validId(h?.home_id) && h.home_id !== 'shared')
    .map(h => ({ id: h.home_id, name: label(h.name) }));
  const homeIds = new Set(known.map(h => h.id));
  // miot-mcp redirects split channels to a physical parent. Neither is an isolated grant.
  const parents = new Set(devices.flatMap(d => [d?.parent_device_id, d?.device_id?.match?.(/^(.+)\.s\d+$/i)?.[1]]));
  const seen = new Set();
  const available = [];
  for (const d of devices) {
    if (!standalone(d) || parents.has(d.device_id) || !homeIds.has(d.home_id)) continue;
    if (seen.has(d.device_id)) fail('MIJIA_UNAVAILABLE');
    seen.add(d.device_id);
    available.push({
      id: d.device_id, name: label(d.name), model: label(d.model), room: label(d.room_name),
      homeId: d.home_id, online: typeof d.online === 'boolean' ? d.online : null,
    });
  }
  return { homes: known, devices: available };
}

function capabilities(data) {
  const controls = [];
  for (const c of data.capability_schema?.capabilities ?? []) {
    if (c?.kind !== 'property' || c.readable !== true || c.writable !== true) continue;
    const property = c.name;
    const schema = c.value_schema;
    if (property === 'power' && schema?.type === 'bool') controls.push({ property, type: 'boolean' });
    if (!Object.hasOwn(operations, property) || !['int', 'uint', 'float'].includes(schema?.type)) continue;
    const control = { property, type: schema.type === 'float' ? 'number' : 'integer' };
    if (Array.isArray(schema.enum) && schema.enum.length) {
      control.choices = schema.enum.filter(e => Number.isFinite(e?.value)).slice(0, 100)
        .map(e => ({ value: e.value, label: label(e.description) }));
      if (!control.choices.length) continue;
    } else {
      const range = schema.range;
      if (!Array.isArray(range) || ![2, 3].includes(range.length) || !range.every(Number.isFinite) ||
          range[0] > range[1] || range[2] <= 0 || property === 'mode') continue;
      control.range = range;
    }
    controls.push(control);
  }
  return controls;
}

function matches(control, value) {
  if (control.type === 'boolean') return typeof value === 'boolean';
  if (!Number.isFinite(value) || value < 0 || value > 10000 || (control.type === 'integer' && !Number.isInteger(value))) return false;
  if (control.choices) return control.choices.some(item => item.value === value);
  const [min, max, step] = control.range;
  const steps = (value - min) / step;
  return value >= min && value <= max && (!step || Math.abs(steps - Math.round(steps)) < 1e-8);
}

function checkTarget(data, device) {
  const d = data.device;
  if (!standalone(d) || d.device_id !== device.id || d.home_id !== device.homeId || label(d.model) !== device.model) fail('FORBIDDEN');
}

export async function inspectDevice(session, device, change) {
  const target = { device_id: device.id, refresh: false };
  const data = await session.call('get_device_capabilities', { ...target, verbose: true });
  checkTarget(data, device);
  const controls = capabilities(data);
  if (!change) {
    const state = Object.fromEntries(Object.entries(data.state ?? {}).filter(([key, value]) =>
      readings.has(key) && (typeof value === 'boolean' || Number.isFinite(value))));
    return { device, state, controls };
  }
  const { property, value } = change;
  const control = controls.find(c => c.property === property);
  if (device.online !== true || !control) fail('MIJIA_UNSUPPORTED');
  if (!matches(control, value)) fail('INVALID_ARGUMENT');
  const operation = property === 'power' ? (value ? 'turn_on' : 'turn_off') : operations[property];
  try {
    change.beforeWrite();
    const receipt = await session.call('control_device', { ...target, operation, value });
    checkTarget(receipt, device);
    if (receipt.execution?.operation !== operation || receipt.execution?.capability !== property || receipt.execution?.value !== value) fail('MIJIA_CONTROL_UNCONFIRMED');
    // Upstream overwrites current_state optimistically. Only a separate read can confirm the target.
    const observed = await session.call('get_device_status', target);
    checkTarget(observed, device);
    if (observed.state?.[property] !== value) fail('MIJIA_CONTROL_UNCONFIRMED');
    return { deviceId: device.id, property, value, verified: true };
  } catch { fail('MIJIA_CONTROL_UNCONFIRMED'); }
}
