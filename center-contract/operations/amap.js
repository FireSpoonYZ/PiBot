import { readOperation, writeOperation, destructiveOperation } from './schema.js';

const text = { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' };
const choice = (...values) => ({ type: 'string', enum: values });
const list = (items, maxItems = 20) => ({ type: 'array', items, minItems: 1, maxItems });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const point = {
  ...object({
    longitude: { type: 'number', minimum: -180, maximum: 180 },
    latitude: { type: 'number', minimum: -90, maximum: 90 },
    coordinateSystem: choice('WGS84', 'GCJ02'),
  }),
  description: '仅传这三个字段。手机即时定位选 WGS84（由中心转换）；高德返回的经纬度选 GCJ02，勿猜测坐标系。',
};
const route = { origin: point, destination: point };
const map = (name, description, properties, required = Object.keys(properties)) => readOperation({
  name: `amap_${name}`, description: `高德地图：${description}`, properties, required,
});

export const operations = Object.freeze([
  map('text_search', '按关键词搜索地点 POI。', { keywords: text, city: text, types: text }, ['keywords']),
  map('around_search', '搜附近地点，radius 单位米；用手机位置时注意定位时间和精度。', {
    location: point, keywords: text, radius: { type: 'integer', minimum: 1, maximum: 50000 },
  }, ['location']),
  map('search_detail', '按搜索返回的 POI id 查详情和经纬度。', { id: text }),
  map('geo', '将地址编码为高德经纬度。', { address: text, city: text }, ['address']),
  map('regeocode', '经纬度逆地理编码，查所在行政区。', { location: point }),
  map('ip_location', '按用户指定的 IPv4 地址查大致区域，不代表手机当前位置。', { ip: { ...text, maxLength: 15 } }),
  map('weather', '按城市名或 adcode 查天气预报。', { city: text }),
  map('distance', '多起点到同一终点的距离，0 直线、1 驾车、3 步行。', {
    origins: list(point), destination: point, type: choice('0', '1', '3'),
  }, ['origins', 'destination']),
  map('bicycling', '骑行路线（500 公里内）。', route),
  map('direction_driving', '驾车路线。', route),
  map('direction_walking', '步行路线（100 公里内）。', route),
  map('direction_transit_integrated', '公交、地铁等公共交通路线。city 和 cityd 分别为起点、终点城市。', { ...route, city: text, cityd: text }),
  map('navigation', '生成到目的地的高德 App 导航链接，需用户打开。', { destination: point }),
  writeOperation({
    name: 'amap_personal_map', description: '将每日行程及各站点导入高德生成专属地图链接，需用户打开。',
    properties: { name: text, days: list(object({ description: text, points: list(object({ name: text, location: point })) }), 14) },
    required: ['name', 'days'],
  }),
]);

// Original PiBot instructions, based on the public AMap ride-hailing workflow and tool contracts.
export const taxiGuidance = `高德打车（中国大陆）：叫车、预约、询价走 taxi_plan；普通路线用地图。家、公司等别名、城市不明确、上下车点不唯一或跨城时先问清；当前位置要具体地点，不用 IP 或坐标猜上车点。结合本轮明确要求和用户已告知的偏好，快车对应经济，一口价对应特惠，人数较多提醒确认座位。预约核实北京时间、出发或到达二选一。选点列出候选和地址，让用户选，名称原样带 pointId 续查。拿到报价后完整展示实际上下车点、途经点、时间、已选及可选车型与预估价，允许随时调整；改条件需保留其他有效偏好、去掉 pointId、重新报价并展示（若仍要叫车则用新 planId 重新提请确认）。区分意图：仅询价或比价时只调 taxi_plan 展示报价，不要调 taxi_order；用户明确要求叫车或预约且地点、时间、选点已确定时，在同一轮内拿到最终报价后即用本次 planId 调 taxi_order 发起确认，不要先让用户在聊天里答复“同意/确认”后再二次确认。取消订单先调 taxi_query 核清目标订单，确认用户要取消指定订单后即用对应 orderId 调 taxi_cancel 发起确认。提请不等于成功：PiBot 对话内会直接显示确认卡，由本人在当前卡上点击一次直接提交；若返回 reviewUrl（外部 MCP 场景），请原样提供该链接由本人登录中心核对确认，勿引导去管理设置页查找。若取消产生费用需再次确认，仍等本人在更新后的卡上决定。仅在用户本人直接发起的对话中提请，不得自行批准、把普通聊天文本当授权、重复提交或把未决/未知说成成功；超时、不确定或提交后先查单并以高德 App 为准。勿在聊天索取 Key、验证码等；Key 与开关仅本人在连接器配置，车内录音录像授权和免密支付签约在高德 App 办。发票或客服请到高德地图打车页头像入口，客服电话 4008802252。`;

const ref = { type: 'string', pattern: '^[a-f0-9-]{36}$' };
const time = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2} [0-2]\\d:[0-5]\\d$', description: '北京时间 yyyy-MM-dd HH:mm；即时用车省略。' };
const vehicles = ['经济', '优享', '商务', '豪华', '专车', '特惠', '出租车', '无人车', '顺风车', '拼车', '接机单', '送机单', '代驾', '秒送跑腿', '包车'];
const preferences = (...values) => ({ type: 'array', maxItems: 30, items: values.length ? choice(...values) : text });
export const taxiOperations = Object.freeze([
  readOperation({
    name: 'taxi_plan', description: `即时/预约报价，不下单；城市用行政区全称，地点用具体名称。${taxiGuidance}`,
    properties: {
      origin: text, destination: text, origin_city: text, destination_city: text, departure_time: time, arrival_time: time,
      vehicle_type: preferences(...vehicles, ...vehicles.map(v => `不要${v}`)), vehicle_brands: preferences(),
      price_range: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'string', pattern: '^(?:[0-9]{1,7}(?:\\.[0-9]{1,2})?)?$' }, description: '最低和最高价（元），无限制的一端用空字符串。' },
      price_reference: text, power_source: choice('油车', '电车'), vehicle_body: preferences('MPV', 'SUV'),
      incar_environment: preferences('空气清新'), driver_requirements: preferences('驾驶平稳', '服务好', '保持车内安静', '提前开窗通风', '不要打电话'),
      route_requirements: preferences('不走高速', '拥堵少', '最快', '最便宜'), waypoints: preferences(), pointId: ref,
    }, required: ['origin', 'destination', 'origin_city', 'destination_city'],
  }),
  readOperation({ name: 'taxi_query', description: '查高德打车订单；查详情用此前返回的 orderId；不要猜测订单标识。', properties: { orderId: ref, scene: choice('列表', '详情') } }),
  writeOperation({ name: 'taxi_order', description: '用本次已展示报价的 planId 发起下单确认（仅发起待确认，不等于下单成功）。仅在用户明确要求叫车或预约时调用，纯询价勿调；PiBot 对话内直接展示确认卡，外部 MCP 返回 reviewUrl 由本人登录核对确认。卡上点击一次即授权提交，勿先让用户口头答复再重复确认，不得重复请求。', properties: { planId: ref }, required: ['planId'] }),
  destructiveOperation({ name: 'taxi_cancel', description: '用已查得的 orderId 发起取消订单确认（仅发起待确认，不等于已取消，若有取消费需本人再次确认）。先用 taxi_query 核清目标订单；PiBot 对话内直接展示确认卡，外部 MCP 返回 reviewUrl 由本人登录核对确认，勿引导去管理页，不得重复请求。', properties: { orderId: ref }, required: ['orderId'] }),
]);
