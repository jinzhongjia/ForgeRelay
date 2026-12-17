import type { Message } from "../core/messages";
import type { PanelMessageKey } from "./en";

export const panelZhCN: Record<PanelMessageKey, Message> = {
  "panel.common.set": "已设置",
  "panel.common.notSet": "未设置",

  "panel.check.webhookSecret.label": "Webhook secret 已设置",
  "panel.check.webhookSecret.missing": "未设置：webhook 将被拒绝",
  "panel.check.pepper.label": "Pepper 已设置",
  "panel.check.pepper.missing": "未设置：设备凭证校验不可用",
  "panel.check.completion.label": "Completion secret 已设置",
  "panel.check.completion.missing": "未设置：执行完成回调不可用",
  "panel.check.appId.label": "GitHub App ID 已设置",
  "panel.check.appPrivateKey.label": "GitHub App 私钥已设置",
  "panel.check.appPrivateKey.missing": "未设置：请用 stdin 方式写入 PKCS#8 PEM（见 README）",
  "panel.check.appPrivateKey.pkcs1":
    "格式无效：检测到 PKCS#1（BEGIN RSA PRIVATE KEY），请先转换为 PKCS#8（BEGIN PRIVATE KEY）",
  "panel.check.appPrivateKey.missingPemLines":
    "格式无效：缺少 BEGIN/END PRIVATE KEY 行，请粘贴 PKCS#8 PEM 全文",
  "panel.check.appPrivateKey.valid": "已设置（PKCS#8 格式有效）",
  "panel.check.publicUrl.label": "PUBLIC_URL 已绑定真实域名并与当前请求一致",
  "panel.check.publicUrl.placeholder":
    "PUBLIC_URL 仍为占位值：请先绑定自定义域名，再把 PUBLIC_URL 改成与该域名完全一致（协议+主机名，无尾斜杠）后重新部署",
  "panel.check.publicUrl.match": "已设置，与当前面板请求来源一致",
  "panel.check.publicUrl.mismatch":
    "与当前面板请求来源不一致（PUBLIC_URL 来源 {expectedOrigin}，当前请求 {requestOrigin}）",
  "panel.check.githubSync.label": "GitHub 同步状态",
  "panel.check.githubSync.never": "尚未同步：请在 GitHub 页点击「立即同步」",
  "panel.check.githubSync.result":
    "{status}（{installations} 个安装，{repositories} 个仓库），上次同步 {time}{errorPart}",
  "panel.check.githubSync.succeeded": "成功",
  "panel.check.githubSync.failed": "失败",
  "panel.check.githubSync.errorPart": "，错误：{message}",
  "panel.check.account.label": "账户已设置并启用 TOTP",
  "panel.check.account.missing": "未设置：请完成首次设置（需要 SETUP_TOKEN，见 README）",
  "panel.check.setupToken.label": "SETUP_TOKEN 已在设置完成后删除",
  "panel.check.setupToken.deleteAfterSetup": "设置完成后请删除 SETUP_TOKEN secret",
  "panel.check.setupToken.deleted": "已删除",
  "panel.check.setupToken.pendingSetup": "尚未完成首次设置：SETUP_TOKEN 用于首次设置",
  "panel.check.setupToken.missingBeforeSetup": "尚未完成首次设置，且未配置 SETUP_TOKEN",
  "panel.check.allowlist.label": "所有生效配置的触发器都声明了非空发送者白名单",
  "panel.check.allowlist.noConfigs": "暂无生效配置",
  "panel.check.allowlist.pass": { other: "已检查 {count} 个生效配置，全部通过" },
  "panel.check.allowlist.missing": "缺少白名单：{list}",
  "panel.check.allowlist.problem": "{repo} / 触发器 {trigger}",
  "panel.check.botLoop.label": "不存在 bot 循环风险警告",
  "panel.check.botLoop.none": "未发现 bot 循环警告",
  "panel.check.botLoop.warning": "触发器 {trigger} 放行 bot 且步骤可写 {permissions}，可能形成循环",

  "panel.starter.daemonComment":
    "配对后从「设备」页复制的设备 slug;仓库必须已在该设备上克隆到 cwd 的绝对路径",
  "panel.starter.modeComment1": "无人值守运行需要显式 mode,否则 agent 可能卡在权限确认上;",
  "panel.starter.modeComment2":
    "bypassPermissions 风险较高（工具调用不再逐个确认），仅自用环境使用",
};
