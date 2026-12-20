# LoomWeave 缺陷记录

使用过程中发现的缺陷。只记录，不自动修复；确认后再处理。

格式：`- [ ] **标题** - 现象 / 复现 / 期望 / 影响 / 状态`

## 待修复

（无）

## 已修复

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
