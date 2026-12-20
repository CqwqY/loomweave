// Lexicon for the semantic code graph: maps identifiers (standard library,
// Three.js, DOM, and common game-dev verbs) to plain Chinese so a statement
// reads like a sentence instead of a wall of English. Project-specific names
// come from a `loomweave.lexicon.json` next to the project's package.json
// and from `fieldSchema()` labels; anything still unknown is split by camel-
// case and looked up word by word, then left as-is.

// Built-in: fully qualified names first (Math.min), then bare members (.set).
const BUILTIN = {
  // Math
  'Math.min': '最小值', 'Math.max': '最大值', 'Math.abs': '绝对值', 'Math.random': '随机数',
  'Math.sin': '正弦', 'Math.cos': '余弦', 'Math.tan': '正切', 'Math.atan2': '反正切',
  'Math.sqrt': '平方根', 'Math.pow': '幂', 'Math.floor': '向下取整', 'Math.ceil': '向上取整',
  'Math.round': '四舍五入', 'Math.hypot': '距离', 'Math.sign': '符号', 'Math.PI': '圆周率',
  'Math.clamp': '夹在区间内', 'Math.lerp': '线性插值',
  // Global
  'Number': '转数字', 'String': '转文本', 'Boolean': '转布尔', 'parseInt': '解析整数', 'parseFloat': '解析小数',
  'JSON.parse': '解析 JSON', 'JSON.stringify': '转 JSON 文本', 'Object.keys': '所有键', 'Object.values': '所有值',
  'Object.entries': '键值对', 'Array.from': '转数组', 'Array.isArray': '是数组吗', 'isNaN': '不是数字吗',
  'console.log': '打印', 'console.warn': '警告', 'console.error': '报错', 'setTimeout': '延时', 'setInterval': '每隔',
  'requestAnimationFrame': '下一帧', 'performance.now': '当前时间',
  // DOM
  'document.querySelector': '查找元素', 'document.querySelectorAll': '查找所有元素', 'document.getElementById': '按 ID 找元素',
  'document.createElement': '新建元素', 'document.body': '文档主体', 'document.addEventListener': '监听事件',
  'document.removeEventListener': '停止监听', 'window.addEventListener': '监听窗口事件', 'window.removeEventListener': '停止监听窗口事件',
  'window.innerWidth': '窗口宽', 'window.innerHeight': '窗口高', 'addEventListener': '监听', 'removeEventListener': '停止监听',
  'querySelector': '查找', 'querySelectorAll': '查找全部', 'getElementById': '按 ID 查找', 'createElement': '新建元素',
  'appendChild': '添加子元素', 'removeChild': '移除子元素', 'classList.add': '添加样式', 'classList.remove': '移除样式',
  'classList.toggle': '切换样式', 'classList.contains': '有样式吗', 'setAttribute': '设置属性', 'getAttribute': '读取属性',
  'getBoundingClientRect': '屏幕位置', 'textContent': '文本', 'innerHTML': '内部 HTML', 'focus': '聚焦', 'blur': '失焦',
  'preventDefault': '阻止默认行为', 'stopPropagation': '停止冒泡', 'closest': '最近的匹配祖先', 'matches': '匹配吗',
  'requestPointerLock': '锁定鼠标', 'exitPointerLock': '解锁鼠标', 'setTimeout': '延时',
  // Array / String
  'push': '追加', 'pop': '弹出末尾', 'shift': '弹出开头', 'unshift': '插到开头', 'splice': '删除并插入',
  'slice': '截取', 'concat': '拼接', 'join': '用…连接', 'split': '按…拆分', 'indexOf': '位置',
  'find': '找到第一个', 'findIndex': '找到第一个的位置', 'filter': '筛选', 'map': '逐个变换', 'reduce': '累加',
  'forEach': '逐个处理', 'some': '有满足的吗', 'every': '全都满足吗', 'includes': '包含吗', 'contains': '包含吗',
  'sort': '排序', 'reverse': '反转', 'flat': '摊平', 'trim': '去首尾空白', 'replace': '替换', 'startsWith': '以…开头吗',
  'endsWith': '以…结尾吗', 'toLowerCase': '转小写', 'toUpperCase': '转大写', 'padStart': '左填充', 'repeat': '重复',
  'has': '包含', 'get': '取', 'set': '设为',
  'add': '加入', 'delete': '删除', 'clear': '清空', 'size': '数量',
};

// Three.js: members on vectors / objects / scene. Matched on `.name` when the
// receiver is not itself translated (position, rotation, scale, color ...).
const THREE_MEMBER = {
  'position': '位置', 'rotation': '旋转', 'scale': '缩放', 'color': '颜色', 'visible': '可见',
  'x': 'x', 'y': 'y', 'z': 'z', 'w': 'w', 'r': 'r', 'g': 'g', 'b': 'b',
  'min': '最小', 'max': '最大', 'length': '长度',
  'copy': '复制为', 'clone': '克隆', 'add': '加上', 'sub': '减去', 'multiply': '乘以', 'divide': '除以',
  'addScaledVector': '加上缩放后的', 'normalize': '归一化', 'dot': '点积', 'cross': '叉积', 'distanceTo': '到…的距离',
  'set': '设为', 'setX': 'x 设为', 'setY': 'y 设为', 'setZ': 'z 设为', 'setScalar': '全部设为',
  'lerp': '插值到', 'applyQuaternion': '应用四元数', 'applyAxisAngle': '绕轴旋转', 'applyMatrix4': '应用矩阵',
  'toArray': '转数组', 'fromArray': '从数组读取', 'getWorldPosition': '世界坐标',
  'lookAt': '看向', 'translateX': '沿 x 平移', 'translateY': '沿 y 平移', 'translateZ': '沿 z 平移',
  'rotateX': '绕 x 转', 'rotateY': '绕 y 转', 'rotateZ': '绕 z 转',
  'add': '加入', 'remove': '移除', 'traverse': '遍历', 'getObjectByName': '按名字找', 'attach': '挂到',
  'geometry': '几何体', 'material': '材质', 'children': '子对象', 'parent': '父对象', 'name': '名字',
  'updateMatrixWorld': '更新世界矩阵', 'updateProjectionMatrix': '更新投影矩阵',
  'render': '渲染', 'setSize': '设置尺寸', 'setPixelRatio': '设置像素比', 'setAnimationLoop': '每帧执行', 'dispose': '释放',
  'setFromCamera': '从相机发射', 'intersectObjects': '检测相交', 'raycast': '射线检测', 'intersects': '交点',
  'setClearColor': '设置清屏色', 'castShadow': '投射阴影', 'receiveShadow': '接收阴影',
  'fov': '视野角', 'aspect': '宽高比', 'near': '近裁面', 'far': '远裁面', 'quaternion': '四元数', 'up': '上方向',
  'target': '目标', 'intensity': '强度', 'opacity': '不透明度', 'transparent': '透明',
};

// Three.js constructors.
const THREE_NEW = {
  'Vector3': '三维向量', 'Vector2': '二维向量', 'Vector4': '四维向量', 'Color': '颜色', 'Mesh': '网格',
  'BoxGeometry': '盒子几何体', 'SphereGeometry': '球体几何体', 'PlaneGeometry': '平面几何体', 'CylinderGeometry': '圆柱几何体',
  'ConeGeometry': '圆锥几何体', 'TorusGeometry': '圆环几何体', 'MeshStandardMaterial': '标准材质', 'MeshBasicMaterial': '基础材质',
  'MeshLambertMaterial': '兰伯特材质', 'MeshPhongMaterial': '冯氏材质', 'Scene': '场景', 'PerspectiveCamera': '透视相机',
  'OrthographicCamera': '正交相机', 'WebGLRenderer': '渲染器', 'DirectionalLight': '平行光', 'AmbientLight': '环境光',
  'PointLight': '点光源', 'SpotLight': '聚光灯', 'HemisphereLight': '半球光', 'Raycaster': '射线', 'Clock': '计时器',
  'Group': '组', 'Object3D': '3D 对象', 'BufferGeometry': '缓冲几何体', 'Float32BufferAttribute': '浮点缓冲', 'Texture': '贴图',
  'TextureLoader': '贴图加载器', 'Quaternion': '四元数', 'Euler': '欧拉角', 'Matrix4': '矩阵', 'Box3': '包围盒', 'Sphere': '包围球',
  'Line': '线', 'LineBasicMaterial': '线材质', 'Points': '点云', 'Sprite': '精灵', 'CanvasTexture': '画布贴图',
};

// Common game-dev / app verbs and nouns for camel-case splitting. A name is
// split into words; each word is looked up here; unknown words are kept.
const WORDS = {
  // verbs
  show: '显示', hide: '隐藏', toggle: '切换', set: '设置', get: '读取', update: '更新', draw: '绘制', render: '渲染',
  add: '添加', remove: '移除', delete: '删除', clear: '清空', reset: '重置', init: '初始化', create: '创建', destroy: '销毁',
  start: '开始', stop: '停止', pause: '暂停', resume: '继续', play: '播放', run: '运行', spawn: '生成', kill: '杀死',
  move: '移动', rotate: '旋转', scale: '缩放', jump: '跳', fire: '开火', shoot: '射击', hit: '命中', hurt: '受伤', heal: '治疗',
  pick: '选取', select: '选择', focus: '聚焦', open: '打开', close: '关闭', mount: '挂载', unmount: '卸载', load: '加载',
  save: '保存', sync: '同步', apply: '应用', check: '检查', is: '是否', has: '有', can: '能否', should: '应当',
  emit: '发出', trigger: '触发', dispatch: '派发', bind: '绑定', unbind: '解绑', attach: '附着', detach: '分离',
  lock: '锁定', unlock: '解锁', request: '请求', release: '释放', push: '推入', pull: '拉取', next: '下一个', prev: '上一个',
  // nouns
  player: '玩家', enemy: '敌人', enemies: '敌人', weapon: '武器', bullet: '子弹', hud: '界面', scene: '场景', camera: '相机',
  mesh: '模型', model: '模型', sprite: '精灵', texture: '贴图', sound: '音效', music: '音乐', input: '输入', key: '按键',
  mouse: '鼠标', pointer: '指针', touch: '触摸', game: '游戏', level: '关卡', world: '世界', map: '地图', wall: '墙',
  floor: '地板', sky: '天空', ground: '地面', health: '生命', hp: '生命', ammo: '弹药', mag: '弹匣', score: '分数', speed: '速度',
  sprint: '疾跑', jump: '跳跃', gravity: '重力', velocity: '速度', vel: '速度', pos: '位置', position: '位置', dir: '方向',
  direction: '方向', angle: '角度', radius: '半径', height: '高度', width: '宽度', depth: '深度', size: '尺寸', color: '颜色',
  state: '状态', status: '状态', config: '配置', cfg: '配置', options: '选项', params: '参数', args: '参数', data: '数据',
  value: '值', type: '类型', name: '名字', id: '编号', label: '标签', title: '标题', message: '消息', msg: '消息', text: '文本',
  time: '时间', timer: '计时器', delta: '增量', dt: '时间步', frame: '帧', tick: '帧', round: '回合', wave: '波',
  start: '开始', end: '结束', finish: '结束', point: '点', waypoint: '路径点', path: '路径', target: '目标', aim: '瞄准',
  crosshair: '准星', tracer: '弹道', muzzle: '枪口', recoil: '后坐力', reload: '换弹', reloading: '换弹中', alive: '存活',
  dead: '死亡', death: '死亡', spawn: '出生', respawn: '重生', hitbox: '碰撞盒', collider: '碰撞体', solid: '实心', box: '盒子',
  bounds: '边界', min: '最小', max: '最大', range: '范围', limit: '上限', count: '数量', total: '总计', index: '索引', idx: '索引',
  dom: '页面元素', el: '元素', element: '元素', root: '根', body: '主体', head: '头部', ui: '界面', btn: '按钮', button: '按钮',
  document: '文档', globalThis: '全局', json: 'JSON 数据', fetch: '请求',
  from: '来自', to: '到', with: '带有', without: '不带', register: '注册', playing: '播放中', running: '运行中', paused: '已暂停', owner: '所属',
  overlay: '覆盖层', panel: '面板', menu: '菜单', screen: '屏幕', window: '窗口', view: '视图', viewport: '视口', canvas: '画布',
  event: '事件', events: '事件', listener: '监听器', handler: '处理函数', callback: '回调', fn: '函数', func: '函数', callback: '回调',
  loop: '循环', anim: '动画', animation: '动画', frame: '帧', fps: '帧率', elapsed: '已过时间', duration: '时长', delay: '延迟',
  obj: '对象', object: '对象', item: '项', items: '项', list: '列表', array: '数组', arr: '数组', collection: '集合', entities: '实体',
  entity: '实体', node: '节点', parent: '父级', child: '子级', children: '子级', sibling: '同级', owner: '所属', field: '字段',
  fields: '字段', schema: '结构', result: '结果', results: '结果', error: '错误', err: '错误', warning: '警告', info: '信息',
  log: '日志', debug: '调试', trace: '追踪', test: '测试', assert: '断言', valid: '有效', invalid: '无效', enabled: '启用',
  disabled: '禁用', active: '激活', inactive: '未激活', visible: '可见', hidden: '隐藏', fresh: '新', stale: '旧',
  forward: '前', backward: '后', back: '后', left: '左', right: '右', up: '上', down: '下', strafe: '横移', yaw: '偏航', pitch: '俯仰',
  roll: '翻滚', sensitivity: '灵敏度', offset: '偏移', origin: '原点', center: '中心', pivot: '支点', axis: '轴', axes: '轴',
  normal: '法线', tangent: '切线', distance: '距离', dist: '距离', len: '长度', length: '长度', magnitude: '大小', scale: '缩放',
  // common adjectives / misc
  new: '新', old: '旧', big: '大', small: '小', first: '首个', last: '最后', main: '主', default: '默认', custom: '自定义',
  local: '本地', global: '全局', world: '世界', local: '本地', inner: '内', outer: '外', top: '上', bottom: '下', side: '侧',
  north: '北', south: '南', east: '东', west: '西', front: '前', rear: '后', cover: '掩体', pillar: '柱子', arena: '竞技场',
  wave: '波', enemy: '敌人', restart: '重新开始', pause: '暂停', resume: '继续', over: '结束', win: '胜利', lose: '失败',
  score: '分数', best: '最佳', high: '高', low: '低', max: '最大', min: '最小', current: '当前', previous: '上一个', next: '下一个',
  is: '是否', has: '有', can: '能否', was: '曾经', will: '将', alive: '存活', dead: '死亡', running: '运行中', idle: '待机',
  armed: '就绪', locked: '已锁定', unlocked: '未锁定', enabled: '启用', disabled: '禁用', reloading: '换弹中', ready: '就绪',
  // Three / runtime names that show up a lot
  three: 'Three', T: 'Three', THREE: 'Three', renderer: '渲染器', scene: '场景', camera: '相机', geometry: '几何体', material: '材质',
  light: '光', shadow: '阴影', fog: '雾', background: '背景', ambient: '环境', directional: '平行', point: '点', spot: '聚',
  helper: '辅助', grid: '网格', axes: '坐标轴', clock: '计时器', ray: '射线', caster: '投射器', hit: '命中', box: '盒子', sphere: '球',
  plane: '平面', circle: '圆', ring: '环', tube: '管', lathe: '车削', extrude: '挤出', shape: '形状', curve: '曲线', spline: '样条',
  buffer: '缓冲', attribute: '属性', uniform: ' uniform', shader: '着色器', vertex: '顶点', fragment: '片元', program: '程序',
  texture: '贴图', map: '贴图', normalMap: '法线贴图', envMap: '环境贴图', alphaMap: '透明贴图', wrap: '包裹', filter: '过滤',
  linear: '线性', nearest: '最近', mip: 'mip', anisotropy: '各向异性', image: '图像', canvas: '画布', video: '视频',
  // more app / game words seen in real projects
  owner: '所属', ownerOf: '所属', state: '状态', status: '状态', fresh: '新', stale: '旧', next: '下一个', prev: '上一个',
  think: '思考', aim: '瞄准', fire: '开火', shoot: '射击', tracer: '弹道', muzzle: '枪口', recoil: '后坐力', reload: '换弹',
  reloading: '换弹中', mag: '弹匣', clip: '弹匣', reserve: '备弹', trigger: '扳机', scope: '瞄准镜', crosshair: '准星',
  round: '回合', wave: '波', arena: '竞技场', pillar: '柱子', cover: '掩体', wall: '墙', floor: '地板', ceiling: '天花板',
  ground: '地面', onGround: '在地面上', airborne: '空中', jump: '跳', sprint: '疾跑', crouch: '蹲', walk: '走',
  sens: '灵敏度', sensitivity: '灵敏度', look: '视角', lookAt: '看向', rotate: '旋转', turn: '转身',
  keys: '按键', key: '按键', code: '编码', mouse: '鼠标', pointer: '指针', button: '按钮', click: '点击', press: '按下', release: '释放',
  hold: '按住', drag: '拖动', wheel: '滚轮', delta: '增量', movement: '移动', dx: 'x 位移', dy: 'y 位移', dz: 'z 位移',
  menu: '菜单', overlay: '覆盖层', screen: '屏幕', start: '开始', restart: '重新开始', pause: '暂停', resume: '继续',
  over: '结束', win: '胜利', lose: '失败', score: '分数', best: '最佳', high: '高', low: '低', rank: '排名',
  health: '生命', hp: '生命', damage: '伤害', armor: '护甲', shield: '护盾', heal: '治疗', respawn: '重生', spawn: '出生',
  death: '死亡', dead: '已死亡', alive: '存活', dying: '濒死',
  msg: '消息', message: '消息', notify: '通知', toast: '提示', banner: '横幅', tooltip: '提示框', modal: '弹窗', dialog: '对话框',
  loading: '加载中', ready: '就绪', idle: '待机', armed: '就绪', running: '运行中', paused: '已暂停', stopped: '已停止',
  init: '初始化', setup: '设置', teardown: '清理', dispose: '释放', destroy: '销毁', reset: '重置', restart: '重新开始',
  tick: '帧', frame: '帧', update: '更新', fixed: '固定', step: '步', dt: '时间步', elapsed: '已过时间', duration: '时长', delay: '延迟',
  ray: '射线', cast: '投射', hit: '命中', miss: '未命中', intersect: '相交', overlap: '重叠', collide: '碰撞', collision: '碰撞',
  box: '盒子', sphere: '球', capsule: '胶囊', bounds: '边界', min: '最小', max: '最大', ext: '范围', extent: '范围',
  random: '随机', rand: '随机', seed: '种子', noise: '噪声', chance: '概率', prob: '概率', weight: '权重',
  player: '玩家', enemy: '敌人', enemies: '敌人', ally: '盟友', npc: 'NPC', bot: '机器人', target: '目标', victim: '受害者',
  weapon: '武器', gun: '枪', rifle: '步枪', pistol: '手枪', shotgun: '霰弹枪', bullet: '子弹', projectile: '投射物', missile: '导弹',
  level: '关卡', stage: '阶段', chapter: '章节', scene: '场景', world: '世界', map: '地图', zone: '区域', area: '区域', room: '房间',
  door: '门', gate: '大门', lift: '电梯', platform: '平台', ladder: '梯子', stairs: '楼梯', ramp: '斜坡', trigger: '触发器',
  light: '光', shadow: '阴影', fog: '雾', sky: '天空', sun: '太阳', moon: '月亮', star: '星星', cloud: '云', rain: '雨', snow: '雪',
  music: '音乐', sound: '音效', sfx: '音效', volume: '音量', mute: '静音', pitch: '音高', play: '播放', stop: '停止', fade: '淡入淡出',
};

// Prepositions that read naturally glued to the following word
// (onGround -> 在地面, spawnPoint -> 出生点).
const PREP = { on: '在', in: '在', at: '在', of: '的', for: '为', to: '到', by: '按', with: '带', from: '从', no: '无' };

// Split a camelCase / snake_case identifier into words.
function splitWords(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

// Build the lexicon: builtin + three + project overrides. `project` is an
// object { "name": "中文", "obj.method": "中文" } and wins over everything.
export function createLexicon(project = {}) {
  const byName = new Map(Object.entries(project));
  const get = (name) => {
    if (byName.has(name)) return byName.get(name);
    if (BUILTIN[name] !== undefined) return BUILTIN[name];
    return null;
  };
  // Member access `.foo` on an object: prefer project override, then Three.js
  // members, then builtin bare members, then camel-case split.
  const member = (recv, prop) => {
    const qualified = `${recv}.${prop}`;
    if (byName.has(qualified)) return byName.get(qualified);
    if (byName.has(prop)) return byName.get(prop);
    if (THREE_MEMBER[prop] !== undefined) return THREE_MEMBER[prop];
    if (BUILTIN[prop] !== undefined) return BUILTIN[prop];
    return words(prop);
  };
  // Method call `x.foo(...)`: same lookup but phrased as a verb. Returns
  // { text, style } where style is 'bare' (just the verb: k 包含 …),
  // 'of' (obj 的 动作) or 'dot' (unknown, keep x.foo).
  const method = (recv, prop) => {
    const qualified = `${recv}.${prop}`;
    if (byName.has(qualified)) return { text: byName.get(qualified), style: 'bare' };
    if (byName.has(prop)) return { text: byName.get(prop), style: 'bare' };
    if (THREE_MEMBER[prop] !== undefined) return { text: THREE_MEMBER[prop], style: 'of' };
    if (BUILTIN[prop] !== undefined) return { text: BUILTIN[prop], style: 'bare' };
    const w = words(prop);
    if (w) return { text: w, style: 'bare' };
    return null;
  };
  const ctor = (name) => {
    if (byName.has(name)) return byName.get(name);
    if (THREE_NEW[name] !== undefined) return THREE_NEW[name];
    return null;
  };
  // Translate an unknown identifier word by word; keep unknown words. A
  // leading preposition (on/in/of/...) glues to the next word, everything
  // else is concatenated: showStart -> 显示开始, onGround -> 在地面.
  const words = (name) => {
    const parts = splitWords(name);
    const lower = parts.map((w) => w.toLowerCase());
    const out = [];
    let translated = 0;
    for (let i = 0; i < parts.length; i++) {
      const w = lower[i];
      if (PREP[w] && i + 1 < parts.length) { out.push(PREP[w]); translated++; continue; }
      // Plural of a known noun reads as the noun (colliders -> 碰撞体).
      const hit = WORDS[w] ?? (w.length > 3 && /s$/.test(w) ? WORDS[w.slice(0, -1)] : undefined);
      if (hit !== undefined) { out.push(hit); translated++; }
      else out.push(parts[i]);
    }
    if (!translated) return null;
    return out.join('');
  };
  return { get, member, method, ctor, words, project: byName };
}

// Default lexicon with no project overrides.
export const LEXICON = createLexicon();
