# LoomWeave 缺陷记录

使用过程中发现的缺陷。只记录，不自动修复；确认后再处理。

格式：`- [ ] **标题** - 现象 / 复现 / 期望 / 影响 / 状态`

## 待修复

（无）

## 已修复

- [x] **代码图语义化：全部标识符走词典，不再只翻关键字** - 现象：上一版只翻了 `if/while/for` 和运算符，`Math.min`、`hud.showStart`、`k.has`、`position.y` 全是英文，用户指出"你自己写的游戏都翻译不出来"。实现：(1) 新增 `src/lexicon.js` 三层词典——标准库/DOM（约 100 条：`Math.min`→最小值、`querySelector`→查找元素、`addEventListener`→监听）、Three.js（向量/材质/灯光/几何体约 80 条：`position`→位置、`set`→设为、`Vector3`→三维向量）、游戏与应用常用词根（约 300 条，用于驼峰拆词：`showStart`→显示开始、`onGround`→在地面上、`spawnPoint`→出生点，介词 `on/in/of` 自动粘到下一个词）。(2) 翻译器所有 `Identifier`/`MemberExpression`/`CallExpression`/`NewExpression` 都查词典：方法调用 `obj.method()` 读作 `obj 动作()` 或 `obj 的动作()`，`this.method()` 读作 `自己 动作()`，属性 `obj.prop` 读作 `obj 的属性`（单字母坐标 `x/y/z` 保持 `.x`）。(3) 翻不出的名字用 `\x01` 包裹，画布渲染成灰色虚线下划线，悬停提示可在词典补充。(4) 项目词典 `<工作目录>/loomweave.lexicon.json`（键可为函数名或 `对象.方法`），优先级最高；自动扫所有打开源码里 `fieldSchema()` 的 `{ key, label }` 作为词典；`loadCodeGraph` 时按需加载，变更后自动重译。(5) fps-starter 附带示例词典 48 条。(6) 条件槽下方直接显示中文读法（`非 自己 的已启用`），不用悬停。(7) 布局改两遍：先按文字估算渲染，再用 DOM 实际高度重排，行内输入框和提示行导致的高度偏差不再造成重叠。验证：selftest codeGraphLexicon（`最小值`/项目覆盖/驼峰拆词/未知灰标）+ 原有 9 项；真机探针 DOM 级重叠 0。
- [x] **代码图重做：从"函数名列表"到语义化流程图** - 现象：函数级把函数排成列加几条穿越线，看不出函数在干什么；语句级节点挤成一团、无法拖动、没有控制流语义。用户期望：像 Scratch/gandi3 那样把语句翻成人话（`while (x != 1)` → "直到 x = 1"），条件和数值直接在图里改。实现：(1) `src/codeparse.js` 新增语义翻译层 `exprPhrase`/`semanticPhrase`，把 AST 翻成中文短语——`如果`/`当…时 重复`/`重复 … 直到`/`对 … 里的每一个 … 重复`/`把 X 设为 Y`/`X 加上 Y`/`非 X`/`X 并且 Y`，运算符 `===`→`=`、`!==`→`≠`、`*`→`×`，`this`→`自己`，三元和一元负在复合表达式里加括号避免歧义；每个数值/字符串/条件都是 `{n}` 槽，带精确 `[start,end)` 源码区间。(2) 画布语句级改为结构化流程视图：复合语句是容器，子语句按源码嵌套缩进（每层左右各收窄），左轨标 `true`/`false`/`循环体`；非容器节点头部直接显示语义短语，槽渲染成行内可编辑输入框（条件紫、字符串绿、数值琥珀）。(3) 函数级按调用深度分列，根函数多的深度自动拆子列，`fit()` 最小缩放 0.7 保证可读；选中函数时只有它的调用边亮，其余淡化，解决穿越线干扰。(4) 画布支持左键/中键拖动平移、滚轮平移、Ctrl+滚轮围绕鼠标缩放（0.4–2.5）、适合窗口。(5) 回写改为按精确区间 `applyEdits`，写前校验源码切片仍与快照一致（否则提示刷新），写后整文件重新解析做语法门禁；写盘后 `scheduleProjectReload` 自动重载项目。验证：selftest codeGraphPhraseIf/For/While/DoWhile/Continue/Return、codeGraphLiteralSlot、codeGraphSlotEditPrecise（改一个字面量其余字节不变）、codeGraphNesting；真机探针 24 节点 0 重叠、rail 对齐、拖动/缩放/回写（20→25）通过。附带修复 `headText` 误用 `callee.arguments` 导致所有调用实参丢失。
- [x] **源码保存后项目不重载，改了不生效** - 现象：改源码保存后点播放，跑的还是旧代码。修复：`flushTab` 对工作目录下的源码文件（js/ts/glsl/css/html）触发 `scheduleProjectReload`，400ms 防抖后 `loadPreview()`。验证：探针保存后日志出现"源码已更新，重新加载项目"。
- [x] **关闭场景丢失检查器编辑** - 根因：`stopPreview` 删除了 live 实体，连带 LiveFields 里的用户编辑一起丢。修复：关闭只清运行时句柄（`liveBounds`/`liveEdges`/`liveCorners`），保留实体和字段；重开时镜像按"文档优先推回"恢复。验证：selftest liveEntitiesKeptOnClose / fpsInspectorEditsSurviveReopen；探针 关闭→重开 后 `insp=7.5, project=7.5`。
- [x] **缺陷4：检查器改了 player 参数，再打开场景就被还原** - 现象：改移动速度等参数，关闭再"打开场景"后回到代码默认值，像被"防篡改"覆盖。根因：没有防篡改（AI 规则只拦 AI，人类编辑优先）；是 `syncLiveIntoDoc` 每次镜像都无条件用项目当前值覆盖文档里的 LiveFields，而项目 mount 时从代码默认值启动，于是文档里保存的编辑被冲掉。修复：镜像时文档已有值的键先 `writeField` 推回项目、再以项目归一化后的返回值更新文档；只有文档没有的键才从项目读。效果：文档成为编辑记录，项目重挂载不会撤销用户改动。验证：selftest fpsDocValueWinsOverProjectDefault（模拟项目回到默认值后重新镜像，值保持）。
- [x] **代码视图无语法高亮** - 原代码面板是纯 textarea。实现：透明 textarea 叠在 `<pre>` 着色层上（同字体/行高/padding，textarea 只画 caret 与选区，scroll 事件同步两层）；零依赖正则分词器，支持 JS/TS、JSON、CSS、HTML、GLSL、Markdown、YAML、Shell，其它退化为纯文本；配色沿用中性主题（关键字紫 / 字符串绿 / 注释灰斜体 / 数字琥珀 / 标签与键亮白），不引入蓝。验证：分词器 10 种语言往返无损 + XSS 转义单测；selftest highlightLayerPresent / highlightTokensForJs / highlightTextRoundTrips / highlightFollowsScroll。附带修复：selftest 改用独立 --user-data-dir 与 Hub 端口，不再与正在运行的 LoomWeave 抢 profile。
- [x] **需求：启动主页 + 恢复上次工作空间** - 实现：普通启动不再自动打开任何目录，显示全屏主页：上次工作空间（高亮 + 打开）、最近工作空间卡片（打开 / 移除）、内置示例卡（复制到 ~/LoomWeave 后打开）、"+ 添加工作空间"。顶栏新增"主页"按钮：关闭当前工作空间回到主页（不写盘）。`LOOMWEAVE_WORKSPACE` / `--selftest` 仍直接进工作区。附带：selftest 改用独立 recent 文件，不再污染用户最近列表。验证：主页探测（无工作区启动 DOM 状态 + 截图）、selftest workspaceHomeHiddenWhenOpen / workspaceRecentHasCurrent / workspaceExamplesListed。
- [x] **缺陷2：播放模式无法键入（WASD 无响应）** - 根因：keydown 绑在 `renderer.domElement`（canvas 不可聚焦，焦点在编辑器窗口），且 `requestPointerLock()` 在 Esc 后 1s 内被 Chromium 拒绝（SecurityError）未 catch。修复：键盘监听改绑 `window` 并以 `enabled && locked` 门控；`requestPointerLock` 返回的 promise 加 catch，拒绝时保持 armed 等用户再点。验证：代码审查（selftest 无法模拟真实焦点）。
- [x] **缺陷3：检查器里关卡参数改不了** - 根因：镜像实体只有文档 `MeshRenderer`，项目只为 player/weapon/enemy 声明了 `fields()`；`writeLiveField` 只对 `LiveFields` 组件写回。修复：runtime 给每个关卡 mesh 挂字段协议（color/castShadow/receiveShadow/solid，solid 切换实时增删碰撞体）；编辑器 `writeLiveField` 对 live 实体的任何组件都尝试 `writeField`，项目无该字段则静默跳过。验证：selftest fpsMeshColorWrites / fpsSolidTogglesCollider。
- [x] **需求：天空盒** - 新增 `src/sky.js`：程序化渐变天球（shader，无贴图，单 draw call），地平线色/天顶色/地面色/地平线高度/渐变指数全部可在检查器改；天球不注册为可编辑对象以外的角色（注册为 `sky` 句柄），每帧跟随相机，编辑器相机同步不受影响。验证：selftest fpsSkyEditable / fpsSkyWrites。
- [x] **缺陷1：编辑模式（非预览状态）显示游戏 UI 与运行逻辑** - 现象：在 LoomWeave 里打开 fps-starter 后，编辑模式下也显示准星/血量/弹药 HUD，游戏循环在后台跑。期望：编辑模式仅"切断"：无 UI、无任何交互，只渲染场景；点"播放"后才进入游戏。修复：项目侧 idle / armed / running 三态，mount 时进入 idle（HUD display:none，玩家/武器/敌人全部停摆）；编辑器侧 live.playing 时不消费 onLiveInput、不画选区/gizmo。验证：selftest fpsHudHiddenInEdit / fpsIdleOnMount / fpsEnemiesStillInEdit 通过。
- [x] **顶栏"运行"键语义混淆** - 现象：顶栏 ▶ 运行 实际控制的是场景进出（打开/关闭项目视图），不是逻辑运行。修复：改为"打开场景 / 关闭场景"按钮（中性样式，打开时高亮）；新增真正的播放键 ▶ 播放 / ■ 停止（强调色，仅对声明了 setRunning 的项目显示），通过 mount 句柄的 setRunning(bool) 控制项目逻辑运行。验证：selftest sceneButtonSeparateFromPlay / playHiddenWithoutSetRunning / fpsPlayButtonShown 通过。

## 待确认 / 低优先

- [ ] **UI 层节点在 2D 视口有渲染但无布局引擎** - 节点能显示，但没有自动排版能力。状态：记录
- [ ] **资源面板仅占位** - 资源面板无实际功能。状态：记录
