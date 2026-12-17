# 小红书扫码登录移植记录

## 目标与基线

用户要求将karin-plugin-kkk的小红书扫码登录移植到首尔云崽kkk插件，编译在Windows本机完成。

- 生产目录：`/root/Yunzai/plugins/kkkkkk-10086`。
- 原本机HEAD：`8f565043d0ae08f6cb757d53c974cfb9692b54b5`，已有28个修改文件及8项未跟踪内容，保持原样。
- 生产基线：`cfd81167fe787601253277f55206f2b8c50a8630`，领先原本机提交记录26个提交。
- 本次隔离工作树基于生产基线，复用本机node_modules，仅在本机编译。
- 457个文件逐字节一致；源码实际差异主要是抖音函数类型与本机附加测试。
- 原本机运行产物滞后：`lib/module/utils/Base.js`、`lib/module/platform/bilibili/api.js`、`push.js`、`getid.js`、`bilibili.js`不同，另缺生产的`fetchFailure.js`。不能将原本机lib整包覆盖生产。
- 生产还有本地配置`config/default_config/renderer.yaml`及项目说明，保留。
- 两端实际Amagi均为`7.0.0-beta.8`，生产锁文件仍是6.5.0；本次不重装或升级依赖。

## 上游来源与兼容性

- npm包：https://www.npmjs.com/package/karin-plugin-kkk?activeTab=versions
- 已读取registry latest：2.45.3，GPL-3.0-only，发布时间2026-11-11T13:06:11.606Z。
- GitHub：https://github.com/ikenxuan/karin-plugin-kkk
- 主分支`packages/core/src/platform/xiaohongshu/auth/login.ts`使用`xiaohongshu.auth.qrcode().watch()`。
- 当前安装Amagi类型定义中小红书仅有sign/apiUrls/fetcher/request，无auth或login；因此不能直接搬主分支调用。
- 最终移植以npm发布版2.45.3为参照；登录模块源码标注上游提交`e97c1c8`，通过独立Amagi`7.0.0-beta.11`实现`xiaohongshu.login.qrcode().watch()`，不替换现有解析依赖。

## 部署检查时间轴（东八区）

- 2026-12-08约23:00：读取服务器逐级项目说明及基线清单。
- 23:55：确认唯一现有PM2守护进程PID761，root所有，socket位于/root/.pm2。
- 随后查询确认云崽应用名yz、id12、PID4115843、online、cwd /root/Yunzai。旧说明id6已过时。
- 状态筛选脚本首次括号错误，未执行服务变更；修正后只读查询成功。

## 验证边界

已完成实现与增量部署。本轮续接核验六项部署文件SHA-256全部匹配；10项登录测试、类型检查与差异格式检查通过。首尔生产进程在锅巴沙盒中收到`kkk小红书扫码登录`后约3.694秒返回二维码，非主人被拒绝，未扫码110秒后超时且配置不变。

真实账号扫码后的凭据交换与保存、真实二次风控和真实聊天客户端显示仍未验证。

本次部署核验包含六项文件 SHA-256 比对、10 项登录单测、类型检查，以及首尔沙盒实际取码与权限拒绝结果。
