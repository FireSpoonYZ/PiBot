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
const virtualKinds = new Set(['group', 'scene', 'virtual']);
const multiChannelDeviceTypes = new Set(['switch', 'outlet', 'relay', 'power-strip']);
const powerAliasRe = /^(?:on|switch[-_]status|power(?:[-_]on|[-_]state)?)(?:[-_]\d+(?:[-_]\d+)?)?$/i;
const secondaryLightRe = /indicator|backlight|night[-_\s]?light|status[-_\s]?led|指示灯|背光|夜灯|状态灯/i;

export const fail = code => { throw Object.assign(new Error(code), { code }); };
const label = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 128) : '';
export const validId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
const normPropKey = name => name.trim().toLowerCase().replace(/_/g, '-');

function isVirtualOrGroup(device) {
  if (typeof device?.device_id === 'string' && /^(?:group|scene|virtual)\./i.test(device.device_id)) return true;
  const deviceType = typeof device?.device_type === 'string' ? device.device_type.trim().toLowerCase() : '';
  if (virtualKinds.has(deviceType)) return true;
  const model = typeof device?.model === 'string' ? device.model.trim().toLowerCase() : '';
  if (model) {
    const parts = model.split('.');
    if (virtualKinds.has(parts[0]) || (parts.length >= 2 && virtualKinds.has(parts[1]))) return true;
  }
  return false;
}

// miot-mcp 2.1.0 only parses lowercase `.s<digits>`, and MIoT siid=1 is always device-information.
// Non-`.sN` split devices strip extra.split in normalize_device, so switchId/channel cannot be proved to be MIoT siid.
function parseChannelMeta(device) {
  const id = device?.device_id;
  const lowerSuffix = typeof id === 'string' ? id.match(/^(.+)\.s(\d+)$/) : null;
  const anySuffix = typeof id === 'string' ? id.match(/^(.+)\.s(\d+)$/i) : null;
  const hasSplitSuffix = Boolean(anySuffix);
  const suffixBase = lowerSuffix && validId(lowerSuffix[1]) ? lowerSuffix[1] : null;
  const suffixSiid = lowerSuffix ? Number(lowerSuffix[2]) : null;
  const badSuffixCase = hasSplitSuffix && !lowerSuffix;

  const rawParent = device?.parent_device_id;
  const hasRawParent = rawParent != null && rawParent !== '';
  const hasRawSiid = device?.channel_siid != null && device?.channel_siid !== '';

  const isChannel = device?.control_topology === 'subdevice_channel' || hasRawParent || hasRawSiid || hasSplitSuffix;
  if (!isChannel) return null;

  const anyBase = anySuffix && validId(anySuffix[1]) ? anySuffix[1] : null;
  const parentCandidate = hasRawParent
    ? (validId(rawParent) ? rawParent : null)
    : suffixBase;
  const parentConflict = Boolean(hasRawParent && anyBase && rawParent !== anyBase);
  const validParent = Boolean(parentCandidate && parentCandidate !== id && !parentConflict && !badSuffixCase);

  const parsedRawSiid = typeof device?.channel_siid === 'number'
    ? device.channel_siid
    : (typeof device?.channel_siid === 'string' && /^\d+$/.test(device.channel_siid) ? Number(device.channel_siid) : NaN);
  const channelSiid = hasRawSiid ? parsedRawSiid : suffixSiid;
  const siidConflict = Boolean(hasRawSiid && suffixSiid != null && parsedRawSiid !== suffixSiid);
  const validSiid = Number.isSafeInteger(channelSiid) && channelSiid >= 2 && !siidConflict && !badSuffixCase;

  return {
    parentId: validParent ? parentCandidate : undefined,
    parentRefs: [validId(rawParent) ? rawParent : null, anyBase].filter(Boolean),
    channelSiid: validSiid ? channelSiid : undefined,
    mapped: Boolean(lowerSuffix && suffixBase && validParent && validSiid && device?.control_topology === 'subdevice_channel'),
  };
}

export async function directory(session) {
  const { homes } = await session.call('list_homes', { refresh: true });
  const { devices } = await session.call('list_devices', { verbose: true });
  if (!Array.isArray(homes) || !Array.isArray(devices)) fail('MIJIA_UNAVAILABLE');

  const known = [];
  const homeIds = new Set();
  for (const h of homes) {
    if (!validId(h?.home_id) || homeIds.has(h.home_id)) continue;
    homeIds.add(h.home_id);
    if (h.home_id === 'shared') {
      known.push({ id: 'shared', name: label(h.name) || 'Shared devices', shared: true });
    } else {
      known.push({ id: h.home_id, name: label(h.name) });
    }
  }

  const idCounts = new Map();
  const parents = new Set();
  // If any sibling under a parent uses `.s1`/siid<2 or conflicting/non-`.sN` numbering,
  // the parent may use 1-based channel indices instead of MIoT siid; mark the whole sibling group unmapped.
  const unsafeParents = new Set();
  for (const d of devices) {
    if (!validId(d?.device_id)) continue;
    idCounts.set(d.device_id, (idCounts.get(d.device_id) ?? 0) + 1);
    const channel = parseChannelMeta(d);
    if (channel) {
      for (const ref of channel.parentRefs) {
        parents.add(ref);
        if (!channel.mapped) unsafeParents.add(ref);
      }
    }
  }

  const seenHomeDevice = new Set();
  const available = [];
  let hasSharedDevices = false;

  for (const d of devices) {
    if (!validId(d?.device_id)) continue;
    const isShared = d.home_id === 'shared';
    if (!isShared && !homeIds.has(d.home_id)) continue;

    const homeDeviceKey = `${d.home_id}\0${d.device_id}`;
    if (seenHomeDevice.has(homeDeviceKey)) continue;
    seenHomeDevice.add(homeDeviceKey);

    const model = label(d.model);
    const isDuplicate = (idCounts.get(d.device_id) ?? 0) > 1;
    const channel = parseChannelMeta(d);
    const isParent = !channel && parents.has(d.device_id);
    const isVirtual = isVirtualOrGroup(d);
    const topology = channel ? 'channel' : (isParent ? 'parent' : 'standalone');
    const channelUnsafe = Boolean(channel && (!channel.mapped || channel.parentRefs.some(ref => unsafeParents.has(ref))));

    let reason = null;
    if (isDuplicate) reason = 'duplicate_device_id';
    else if (isVirtual) reason = 'unsupported_virtual';
    else if (isParent) reason = 'multi_channel_parent';
    else if (channelUnsafe) reason = 'unmapped_channel';
    else if (!channel && d.control_topology !== 'standalone') reason = 'unsupported_virtual';
    else if (isShared && !model) reason = 'unsupported_virtual';

    const selectable = reason === null;
    const entry = {
      id: d.device_id,
      name: label(d.name),
      model,
      room: label(d.room_name),
      homeId: d.home_id,
      online: typeof d.online === 'boolean' ? d.online : null,
      topology,
      selectable,
    };
    if (isShared) entry.shared = true;
    if (channel?.parentId) entry.parentId = channel.parentId;
    if (channel?.channelSiid != null) entry.channelSiid = channel.channelSiid;
    if (!selectable) {
      entry.readOnly = true;
      entry.reason = reason;
    }
    available.push(entry);
    if (isShared) hasSharedDevices = true;
  }

  if (hasSharedDevices && !homeIds.has('shared')) {
    known.push({ id: 'shared', name: 'Shared devices', shared: true });
  }
  return { homes: known, devices: available };
}

function collectRawProperties(data) {
  const lists = [
    data?.mapping_report?.mapped_properties,
    data?.mapping_report?.unmapped_properties,
    data?.mapping_report?.writable_unmapped_properties,
    data?.profile_driven_schema?.writable_properties,
    data?.profile_driven_schema?.readable_properties,
  ];
  const all = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name.trim()) continue;
      const siid = Number.isSafeInteger(item.siid) && item.siid > 0 ? item.siid : null;
      const piid = Number.isSafeInteger(item.piid) && item.piid > 0 ? item.piid : null;
      const writable = item.writable === true || String(item.access ?? '').toLowerCase().includes('w');
      const explicitReadOnly = item.writable === false ||
        (typeof item.access === 'string' && item.access.trim() !== '' && !item.access.toLowerCase().includes('w'));
      const key = `${item.name}\0${siid ?? ''}\0${piid ?? ''}\0${writable ? 1 : 0}\0${explicitReadOnly ? 1 : 0}`;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push({
        name: item.name,
        key: normPropKey(item.name),
        siid,
        piid,
        type: typeof item.type === 'string' ? item.type.trim().toLowerCase() : '',
        writable,
        explicitReadOnly,
        description: typeof item.description === 'string' ? item.description : '',
      });
    }
  }
  return all;
}

function resolveBackingTarget(cap, rawProps, { requireWritable = false } = {}) {
  const backingName = typeof cap?.backing_name === 'string' && cap.backing_name.trim() ? cap.backing_name.trim() : null;
  if (!backingName) return { status: 'unknown', backingName: null, siid: null };

  const key = normPropKey(backingName);
  const matches = rawProps.filter(p => p.key === key);
  if (!matches.length) return { status: 'unknown', backingName, siid: null };

  const siids = new Set();
  const piids = new Set();
  for (const m of matches) {
    if (m.siid == null) return { status: 'ambiguous', backingName, siid: null };
    if (requireWritable && m.explicitReadOnly) return { status: 'ambiguous', backingName, siid: null };
    siids.add(m.siid);
    if (m.piid != null) piids.add(m.piid);
  }
  if (siids.size !== 1 || piids.size > 1) return { status: 'ambiguous', backingName, siid: null };

  const [siid] = siids;
  if (cap.siid != null && cap.siid !== siid) return { status: 'ambiguous', backingName, siid: null };
  return { status: 'verified', backingName, siid };
}

function isMultiChannelDeviceType(data, device) {
  const devType = typeof data?.device?.device_type === 'string' ? data.device.device_type.trim().toLowerCase() : '';
  if (devType) return multiChannelDeviceTypes.has(devType);
  const model = label(data?.device?.model ?? device?.model).toLowerCase();
  const parts = model.split('.');
  return parts.length >= 2 && multiChannelDeviceTypes.has(parts[1]);
}

function hasAmbiguousSwitchPower(data, device, rawProps) {
  if (!isMultiChannelDeviceType(data, device)) return false;
  const siids = new Set();
  for (const p of rawProps) {
    if (!p.writable || p.siid == null) continue;
    if (p.type && p.type !== 'bool' && p.type !== 'boolean') continue;
    if (!powerAliasRe.test(p.name)) continue;
    if (secondaryLightRe.test(p.description)) continue;
    siids.add(p.siid);
  }
  return siids.size > 1;
}

function normalizeValueType(rawType) {
  const type = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
  if (type === 'bool' || type === 'boolean') return 'boolean';
  if (type === 'float' || type === 'double' || type === 'number') return 'number';
  if (type === 'int' || type === 'uint' || /^u?int\d+$/.test(type) || type === 'integer') return 'integer';
  return null;
}

function validRange(range) {
  return Array.isArray(range) && (range.length === 2 || range.length === 3) &&
    range.every(n => typeof n === 'number' && Number.isFinite(n)) &&
    range[0] <= range[1] && (range.length === 2 || range[2] > 0);
}

function matchesRange(type, range, value) {
  const [min, max, step] = range;
  if (value < min || value > max) return false;
  if (step == null) return true;
  if (type === 'integer' && Number.isInteger(min) && Number.isInteger(step)) {
    return (value - min) % step === 0;
  }
  const steps = (value - min) / step;
  return Math.abs(steps - Math.round(steps)) < 1e-8;
}

function capabilities(data, device, rawProps) {
  const expectedTopology = device.topology ?? 'standalone';
  if (expectedTopology === 'parent' || device.readOnly === true || device.selectable === false) {
    const fallbackReason = expectedTopology === 'parent'
      ? 'multi_channel_parent'
      : (expectedTopology === 'channel' ? 'unmapped_channel' : 'no_writable_controls');
    return {
      controls: [], backingNames: new Map(), verifiedChannelProps: new Set(), ambiguousSwitchPower: false,
      readOnlyReason: device.reason || fallbackReason,
    };
  }

  const ambiguousSwitchPower = expectedTopology === 'standalone' && hasAmbiguousSwitchPower(data, device, rawProps);
  const controls = [];
  const backingNames = new Map();
  const seenProps = new Set();
  const verifiedChannelProps = new Set();

  if (expectedTopology === 'channel') {
    const byKey = new Map();
    for (const p of rawProps) {
      if (!byKey.has(p.key)) byKey.set(p.key, new Set());
      byKey.get(p.key).add(p.siid);
    }
    for (const [key, siids] of byKey) {
      if (siids.size === 1 && siids.has(device.channelSiid)) verifiedChannelProps.add(key);
    }
  }

  for (const c of data.capability_schema?.capabilities ?? []) {
    if (c?.kind !== 'property' || c.readable !== true) continue;
    const property = c.name;
    const target = resolveBackingTarget(c, rawProps, { requireWritable: expectedTopology === 'channel' && c.writable === true });
    if (expectedTopology === 'channel' && readings.has(property) && target.status === 'verified' && target.siid === device.channelSiid) {
      verifiedChannelProps.add(property);
    }
    if (c.writable !== true || seenProps.has(property)) continue;
    const isPower = property === 'power';
    if (!isPower && !Object.hasOwn(operations, property)) continue;

    const schema = c.value_schema;
    const valueType = normalizeValueType(schema?.type);
    if (isPower ? valueType !== 'boolean' : (valueType !== 'integer' && valueType !== 'number')) continue;

    // Require pre-flight siid proof on split channels so upstream fallback cannot hit another channel.
    if (expectedTopology === 'channel') {
      if (target.status !== 'verified' || target.siid !== device.channelSiid) continue;
      verifiedChannelProps.add(property);
    } else {
      if (target.status === 'ambiguous') continue;
      if (isPower && ambiguousSwitchPower) continue;
    }

    if (isPower) {
      controls.push({ property, type: 'boolean' });
      seenProps.add(property);
      if (target.backingName) backingNames.set(property, target.backingName);
      continue;
    }

    const control = { property, type: valueType };
    const hasRange = validRange(schema.range);
    if (Array.isArray(schema.enum) && schema.enum.length) {
      const seenValues = new Set();
      const choices = [];
      for (const e of schema.enum) {
        if (typeof e?.value !== 'number' || !Number.isFinite(e.value)) continue;
        if (valueType === 'integer' && !Number.isInteger(e.value)) continue;
        if (hasRange && !matchesRange(valueType, schema.range, e.value)) continue;
        if (seenValues.has(e.value)) continue;
        seenValues.add(e.value);
        choices.push({ value: e.value, label: label(e.description || e.desc_zh_cn || e.desc || e.name) });
        if (choices.length >= 100) break;
      }
      if (!choices.length) continue;
      control.choices = choices;
    } else {
      if (!hasRange || property === 'mode') continue;
      if (valueType === 'integer' && Math.ceil(schema.range[0]) > Math.floor(schema.range[1])) continue;
      control.range = [...schema.range];
    }
    const unit = label(schema.unit);
    if (unit) control.unit = unit;
    controls.push(control);
    seenProps.add(property);
    if (target.backingName) backingNames.set(property, target.backingName);
  }

  let readOnlyReason = null;
  if (!controls.length) {
    if (expectedTopology === 'channel') readOnlyReason = 'unmapped_channel';
    else if (ambiguousSwitchPower) readOnlyReason = 'multi_channel_ambiguous';
    else readOnlyReason = 'no_writable_controls';
  }
  return { controls, backingNames, verifiedChannelProps, ambiguousSwitchPower, readOnlyReason };
}

function matches(control, value) {
  if (control.type === 'boolean') return typeof value === 'boolean';
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (control.type === 'integer' && !Number.isInteger(value)) return false;
  if (control.choices) return control.choices.some(item => item.value === value);
  return matchesRange(control.type, control.range, value);
}

function sameValue(control, actual, expected) {
  if (control.type === 'number') {
    if (typeof actual !== 'number' || !Number.isFinite(actual)) return false;
    const step = control.range?.[2];
    const tol = control.choices ? 1e-6 : (step ? Math.min(1e-4, step / 100) : 1e-4);
    return Math.abs(actual - expected) <= tol;
  }
  return actual === expected;
}

function checkTarget(data, device) {
  const d = data?.device;
  if (!d || !validId(d.device_id) || d.device_id !== device.id || d.home_id !== device.homeId || label(d.model) !== device.model) {
    fail('FORBIDDEN');
  }
  if (device.homeId === 'shared' && !device.model) fail('FORBIDDEN');
  if (isVirtualOrGroup(d)) fail('FORBIDDEN');
  const channel = parseChannelMeta(d);
  const expectedTopology = device.topology ?? 'standalone';
  if (expectedTopology === 'channel') {
    if (!channel?.mapped || channel.parentId !== device.parentId || channel.channelSiid !== device.channelSiid) {
      fail('FORBIDDEN');
    }
    return;
  }
  if (channel || d.control_topology !== 'standalone') fail('FORBIDDEN');
}

export async function inspectDevice(session, device, change) {
  const target = { device_id: device.id, refresh: false };
  const data = await session.call('get_device_capabilities', { ...target, verbose: true });
  checkTarget(data, device);
  const rawProps = collectRawProperties(data);
  const { controls, backingNames, verifiedChannelProps, ambiguousSwitchPower, readOnlyReason } = capabilities(data, device, rawProps);
  const expectedTopology = device.topology ?? 'standalone';

  if (!change) {
    const state = expectedTopology === 'parent' || device.readOnly === true || device.selectable === false
      ? {}
      : Object.fromEntries(Object.entries(data.state ?? {}).filter(([key, value]) =>
        readings.has(key) &&
        (expectedTopology !== 'channel' || verifiedChannelProps.has(key)) &&
        !(ambiguousSwitchPower && key === 'power') &&
        (typeof value === 'boolean' || Number.isFinite(value))));
    return readOnlyReason
      ? { device, state, controls, readOnly: true, readOnlyReason }
      : { device, state, controls };
  }

  if (device.selectable === false || device.readOnly === true || expectedTopology === 'parent') fail('MIJIA_UNSUPPORTED');
  const { property, value } = change;
  const control = controls.find(c => c.property === property);
  if (device.online !== true || data.device?.online === false || !control) fail('MIJIA_UNSUPPORTED');
  if (!matches(control, value)) fail('INVALID_ARGUMENT');

  const operation = property === 'power' ? (value ? 'turn_on' : 'turn_off') : operations[property];
  const expectedBacking = backingNames.get(property) ?? null;
  change.beforeWrite?.();
  try {
    const receipt = await session.call('control_device', { ...target, operation, value });
    checkTarget(receipt, device);
    if (
      receipt.execution?.operation !== operation ||
      receipt.execution?.capability !== property ||
      !sameValue(control, receipt.execution?.value, value)
    ) fail('MIJIA_CONTROL_UNCONFIRMED');
    if (expectedTopology === 'channel' && receipt.execution?.target) {
      const execTarget = receipt.execution.target;
      if (execTarget.siid !== device.channelSiid || (expectedBacking && execTarget.name && execTarget.name !== expectedBacking)) {
        fail('MIJIA_CONTROL_UNCONFIRMED');
      }
    }
    // Upstream overwrites current_state optimistically. Only a separate read can confirm the target.
    const observed = await session.call('get_device_status', target);
    checkTarget(observed, device);
    if (!sameValue(control, observed.state?.[property], value)) fail('MIJIA_CONTROL_UNCONFIRMED');
    return { deviceId: device.id, property, value, verified: true };
  } catch { fail('MIJIA_CONTROL_UNCONFIRMED'); }
}
