# LoomWeave 缺陷记录

使用过程中发现的缺陷。只记录，不自动修复；确认后再处理。

格式：`- [ ] **标题** - 现象 / 复现 / 期望 / 影响 / 状态`

## 待修复

- [ ] **代码视图无语法高亮，仅为 contenteditable** - 代码面板是 contenteditable div，无高亮、无行号。影响：AI 生成的代码难以快速审阅。状态：记录（2026-12-20）

## 已修复

（修复后从上方移到此处，附 commit）

- [x] **缺陷1：编辑模式（非预览状态）显示游戏 UI 与运行逻辑** - 现象：在 LoomWeave 里打开 fps-starter 后，编辑模式下也显示准星/血量/弹药 HUD，游戏循环在后台跑。期望：编辑模式仅"切断"：无 UI、无任何交互，只渲染场景；点"播放"后才进入游戏。修复：项目侧 idle / armed / running 三态，mount 时进入 idle（HUD display:none，玩家/武器/敌人全部停摆）；编辑器侧 live.playing 时不消费 onLiveInput、不画选区/gizmo。验证：selftest fpsHudHiddenInEdit / fpsIdleOnMount / fpsEnemiesStillInEdit 通过。
- [x] **顶栏"运行"键语义混淆** - 现象：顶栏 ▶ 运行 实际控制的是场景进出（打开/关闭项目视图），不是逻辑运行。修复：改为"打开场景 / 关闭场景"按钮（中性样式，打开时高亮）；新增真正的播放键 ▶ 播放 / ■ 停止（强调色，仅对声明了 setRunning 的项目显示），通过 mount 句柄的 setRunning(bool) 控制项目逻辑运行。验证：selftest sceneButtonSeparateFromPlay / playHiddenWithoutSetRunning / fpsPlayButtonShown 通过。

## 待确认 / 低优先

- [ ] **UI 层节点在 2D 视口有渲染但无布局引擎** - 节点能显示，但没有自动排版能力。状态：记录
- [ ] **资源面板仅占位** - 资源面板无实际功能。状态：记录
