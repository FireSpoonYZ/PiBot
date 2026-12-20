import { isIPv4 } from 'node:net';
import { convert, fail, remote } from './remote.js';

const coordinates = point => `${point.longitude.toFixed(6)},${point.latitude.toFixed(6)}`;

// Only use personal map fields declared by the actual Streamable HTTP server.
function personalMap(args) {
  return tools => {
    const names = ['maps_schema_personal_map', 'maps_personal_map', 'personal_map'];
    const tool = tools.find(t => names.includes(t.name));
    const fields = tool?.inputSchema.properties;
    const day = fields?.data?.items?.properties;
    const poi = day?.poiInfoList?.items?.properties;
    if (!fields?.name || !day?.description || !poi?.name || !poi.location) fail('UNSUPPORTED_TARGET');
    const data = args.days.map(({ description, points }, i) => ({
      ...(day.name ? { name: `第 ${i + 1} 天` } : {}), description, poiInfoList: points,
    }));
    return { name: tool.name, arguments: { name: args.name, data } };
  };
}

export async function mapCall(context, operation, input) {
  if (input.ip && !isIPv4(input.ip)) fail('INVALID_ARGUMENT');
  const points = [input.location, input.origin, input.destination, ...(input.origins ?? []),
    ...(input.days?.flatMap(day => day.points.map(p => p.location)) ?? [])].filter(Boolean);
  const gps = points.filter(p => p.coordinateSystem === 'WGS84');
  const converted = new Map();
  for (let i = 0; i < gps.length; i += 40) {
    const batch = gps.slice(i, i + 40);
    const pairs = await convert(context, batch.map(coordinates));
    batch.forEach((point, index) => converted.set(point, pairs[index]));
  }
  const pair = point => converted.get(point) ?? coordinates(point);
  const args = { ...input };
  for (const field of ['location', 'origin', 'destination']) if (args[field]) args[field] = pair(args[field]);
  if (args.origins) args.origins = args.origins.map(pair).join('|');
  if (args.radius) args.radius = String(args.radius);
  if (operation === 'amap_navigation') {
    // https://lbs.amap.com/api/uri-api/guide/travel/route
    return { url: `https://uri.amap.com/navigation?to=${args.destination}&src=PiBot&callnative=1` };
  }
  if (args.days) args.days = args.days.map(day => ({ description: day.description,
    points: day.points.map(p => ({ name: p.name, location: pair(p.location) })),
  }));
  if (operation === 'amap_personal_map') return remote(context, personalMap(args));
  return remote(context, operation.replace(/^amap_/, 'maps_'), args);
}
