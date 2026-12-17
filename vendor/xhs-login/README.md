# 小红书扫码登录独立依赖

这份依赖仅供小红书扫码登录使用。主插件的`@ikenxuan/amagi`继续用于B站、抖音、快手和小红书解析。

固定版本：`@ikenxuan/amagi@7.0.0-beta.11`。本目录提交`package-lock.json`，不要改用latest。Karin 2.45.3内嵌自报beta.9的实现与npm独立beta.9不等价，后者没有小红书扫码接口。

在本机准备依赖：

```sh
npm ci --prefix vendor/xhs-login \
  --registry=https://registry.npmjs.org \
  --ignore-scripts --no-audit --no-fund
```

部署时连同本目录的node_modules上传；全部为JavaScript依赖，不在服务器编译。登录模块明确从本目录加载，缺失时不回退到主插件依赖。

代码来源：karin-plugin-kkk 2.45.3，源码提交`e97c1c8b6da19d6e8159f2314ab2c87e888c265e`。协议由Amagi提供，均为GPL-3.0-only。适配修改：云崽主人命令、独立依赖、二维码直接生成、严格正式会话校验、超时/并发/消息清理、云崽Cookie配置写入。

指令：`kkk小红书扫码登录`（兼容带 `#` 的写法）；为避免其他插件先匹配，建议不带 `#`。仅主人可用。扫码后在APP确认；如出现官方安全验证页面，真人完成后回复「已完成」。未完成验证不保存凭据。

注意：取到二维码不等于已登录。只有最终换票响应明确返回正式session并与Cookie一致，才保存到现有小红书配置。真人扫码、风控和登录后解析仍需账号实测。
