import emailDB from "@/lib/db/email";
import extract from "./extract";
import { findMatchingRule, hasAnyRule, parseForwardTargets, parseForwardMap } from "./rules";
import { sendForwardCopies } from "./forwardCopy";
import sendWebhook from '@/lib/webhook/webhook'
import sendTelegramMessage from '@/lib/telegram/telegram'
import PostalMime from "postal-mime";
import * as cheerio from 'cheerio';
import { dispatchEmailEvent } from "@/lib/mcp/events";
import { DEFAULT_EXTRACT_RESULT } from "@/types";
import type { Email, NewEmail } from "@/types";

/** 内部域名：alle 经 send_email 发出的邮件不会回流为入站，
 *  因此任何入站邮件只要 From 域名是 gear4ai.com，按定义就是伪造的——无需 SPF/DMARC 即可判定 */
const INTERNAL_DOMAIN = 'gear4ai.com';

function isInternalSpoof(fromAddress: string | null): boolean {
    if (!fromAddress) return false;
    const domain = fromAddress.trim().toLowerCase().split('@').pop();
    return domain === INTERNAL_DOMAIN;
}


function replaceTemplateAdvanced(template: string, email: Email): string {
    return template.replace(/{(\w+)}/g, (match, key) => {
        const value = email[key as keyof Email];
        if (value === null || value === undefined) {
            return '';
        }
        return JSON.stringify(String(value)).slice(1, -1);
    });
}

async function readRawMessage(message: ForwardableEmailMessage): Promise<string> {
    const reader = message.raw.getReader();
    let content = "";
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        content += new TextDecoder().decode(value);
    }
    return content;
}

function htmlToText(html: string): string {
    const $ = cheerio.load(html || "")
    $('script').remove();
    $('style').remove();
    $('a').each(function () {
        const $elem = $(this);
        const href = $elem.attr('href');
        const text = $elem.text().trim();

        if (href && text) {
            $elem.replaceWith(`[${text}](${href})`);
        } else if (href) {
            $elem.replaceWith(href);
        }
    });
    return $('body').text().replace(/\s+/g, ' ').trim();
}

/** 解析邮件并组装入库数据（不含 AI 提取结果） */
async function buildBaseEmailData(
    message: ForwardableEmailMessage,
    rawContent: string,
): Promise<{ data: Omit<NewEmail, 'emailType' | 'emailResult' | 'emailResultText' | 'category'>; allContent: string }> {
    const email = await PostalMime.parse(rawContent);
    const emailText = htmlToText(email.html || "");
    const allContent = [email.subject || '', email.text || '', emailText].filter(Boolean).join('\n');

    const emailFromAddress = email.from?.address || message.from || null;
    const emailFromName = email.from?.name || (emailFromAddress ? emailFromAddress.split("@")[0] : null);

    return {
        data: {
            messageId: email.messageId || null,
            fromAddress: emailFromAddress,
            fromName: emailFromName,
            toAddress: (email as unknown as { deliveredTo?: string }).deliveredTo || message.to,
            recipient: JSON.stringify(email.to),
            title: email.subject || null,
            bodyText: email.text || "",
            bodyHtml: email.html || "",
            sentAt: email.date || null,
            receivedAt: new Date().toISOString(),
            emailError: null,
            readStatus: 0,
            direction: 'inbound',
            // 重要性由定时任务的 jev 判断异步回填，入库时为未判断状态
            isImportant: 0,
            importantReason: null,
            importantHandled: 0,
            // 内部冒充防护：From 为内部域名的入站按定义是伪造的，打标后不再自动转发/推送通知
            spoofSuspect: isInternalSpoof(emailFromAddress) ? 1 : 0,
        },
        allContent,
    };
}

/** AI 提取（收信时同步）并存入 D1；分类由定时任务异步批量回填，入库时 category 为 NULL */
async function persistEmail(
    base: Omit<NewEmail, 'emailType' | 'emailResult' | 'emailResultText' | 'category'>,
    allContent: string,
    env: CloudflareEnv,
): Promise<Email> {
    // ENABLE_AI_EXTRACT 默认为开：只有显式设为 'false' 才跳过提取。
    // （曾用 === 'true' 判断开启，但线上变量未生效导致 2026-10-01 起所有邮件被跳过提取，改回默认开。）
    const result = env.ENABLE_AI_EXTRACT?.trim().toLowerCase() === 'false'
        ? { ...DEFAULT_EXTRACT_RESULT }
        : await extract(allContent, env);

    console.log(result.type, result.result, result.result_text);

    const emailData: NewEmail = {
        ...base,
        emailType: result.type,
        emailResult: result.result || "",
        emailResultText: result.result_text || "",
        category: null,
    };

    return emailDB.create(env, emailData);
}

/** 未入库时用于通知模板的虚拟邮件对象 */
function buildVirtualEmail(
    base: Omit<NewEmail, 'emailType' | 'emailResult' | 'emailResultText' | 'category'>,
): Email {
    return {
        id: 0,
        ...base,
        emailType: 'none',
        emailResult: '',
        emailResultText: '',
        category: null,
    };
}

async function notifyTelegram(email: Email, env: CloudflareEnv): Promise<void> {
    if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID && env.TELEGRAM_TEMPLATE) {
        await sendTelegramMessage(
            replaceTemplateAdvanced(env.TELEGRAM_TEMPLATE, email),
            env.TELEGRAM_BOT_TOKEN,
            env.TELEGRAM_CHAT_ID
        );
    } else {
        console.warn('Telegram notify skipped: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID / TELEGRAM_TEMPLATE not fully configured');
    }
}

async function notifyWebhook(email: Email, env: CloudflareEnv): Promise<void> {
    if (env.WEBHOOK_URL && env.WEBHOOK_TEMPLATE) {
        await sendWebhook(replaceTemplateAdvanced(env.WEBHOOK_TEMPLATE, email), env.WEBHOOK_URL);
    } else {
        console.warn('Webhook notify skipped: WEBHOOK_URL / WEBHOOK_TEMPLATE not fully configured');
    }
}

export default async function storeEmail(
    message: ForwardableEmailMessage,
    env: CloudflareEnv
): Promise<void> {
    try {
        const rawContent = await readRawMessage(message);
        const { data: base, allContent } = await buildBaseEmailData(message, rawContent);
        const recipient = base.toAddress || '';
        // 规则匹配必须用 envelope 收件人（message.to，即实际的 gear4ai.com 地址）；
        // Delivered-To 头在上游转发场景下可能是原始邮箱，不可用于匹配
        const envelopeTo = (message.to || '').toLowerCase();

        // ---------- 规则引擎（配置了任何规则时启用） ----------
        if (await hasAnyRule(env)) {
            const rule = await findMatchingRule(env, envelopeTo);

            // 拒收：白名单/黑名单的拦截动作
            if (rule && rule.action === 'reject') {
                message.setReject(`Rejected by rule "${rule.name}"`);
                console.log(`Email to ${envelopeTo} rejected by rule: ${rule.name}`);
                return;
            }

            // 内部冒充防护：From 为内部域名的入站按定义是伪造的——
            // 不再自动转发（防钓鱼链路经 catch-all 流到 Gmail），也不推送 Telegram/Webhook 通知；
            // 仅入库 + Web 端横幅提示，人工复核
            const isSpoof = base.spoofSuspect === 1;
            if (isSpoof) {
                console.warn(`Spoof suspect email blocked from forward/notify: from=${base.fromAddress} to=${envelopeTo} rule=${rule?.name || '(default)'}`);
            }

            // 转发到指定邮箱（目标须为 Email Routing 已验证地址）
            if (rule?.forwardTo && !isSpoof) {
                for (const addr of parseForwardTargets(rule.forwardTo)) {
                    try {
                        await message.forward(addr);
                        console.log(`Email to ${envelopeTo} forwarded to ${addr} by rule: ${rule.name}`);
                    } catch (e) {
                        console.error(`Forward to ${addr} failed (rule: ${rule.name}):`, e);
                    }
                }
            }

            // FORWARD_MAP（worker 变量）：把邮件内容复制一份，经 send_email 发给配置的目标邮箱；
            // 不改变 D1 规则原有的转发/存储/通知行为（命中 catch-all 的邮件照常转发到默认地址）
            const copyTargets = parseForwardMap(env)[envelopeTo];
            if (copyTargets?.length && !isSpoof) {
                await sendForwardCopies(env, base, envelopeTo, copyTargets);
            }

            // 存储（网页端可见 + AI 提取归类）
            const shouldStore = rule ? rule.store === 1 : true;
            let emailForNotify: Email | null = null;
            if (shouldStore) {
                emailForNotify = await persistEmail(base, allContent, env);
                console.log("Email stored successfully:", {
                    id: emailForNotify.id,
                    messageId: emailForNotify.messageId,
                    from: emailForNotify.fromAddress,
                    to: emailForNotify.toAddress,
                    emailType: emailForNotify.emailType,
                    category: emailForNotify.category,
                    rule: rule?.name || '(default)',
                });
            } else {
                emailForNotify = buildVirtualEmail(base);
            }

            // MCP Events：入库成功且非 spoof 才触发 email.received（内部容错，不影响收信）
            if (shouldStore && !isSpoof && emailForNotify) {
                await dispatchEmailEvent(env, emailForNotify);
            }
            if (rule?.notifyTelegram === 1 && !isSpoof) {
                await notifyTelegram(emailForNotify, env);
            }
            if (rule?.notifyWebhook === 1 && !isSpoof) {
                await notifyWebhook(emailForNotify, env);
            }
            return;
        }

        // ---------- 兼容旧行为（未配置任何规则时） ----------
        const res = await persistEmail(base, allContent, env);
        const isSpoofLegacy = res.spoofSuspect === 1;
        // MCP Events：legacy 路径同样触发 email.received（内部容错，不影响收信）
        if (!isSpoofLegacy) {
            await dispatchEmailEvent(env, res);
        }
        if (isSpoofLegacy) {
            console.warn(`Spoof suspect email blocked from notify (legacy path): from=${res.fromAddress}`);
        }

        if (!isSpoofLegacy && env.WEBHOOK_URL && env.WEBHOOK_TEMPLATE && env.WEBHOOK_TYPE.split(',').includes(res.emailType)) {
            await sendWebhook(replaceTemplateAdvanced(env.WEBHOOK_TEMPLATE, res), env.WEBHOOK_URL);
        }

        // 发送到Telegram Bot
        if (!isSpoofLegacy && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID && env.TELEGRAM_TEMPLATE && env.TELEGRAM_TYPE && env.TELEGRAM_TYPE.split(',').includes(res.emailType)) {
            await sendTelegramMessage(
                replaceTemplateAdvanced(env.TELEGRAM_TEMPLATE, res),
                env.TELEGRAM_BOT_TOKEN,
                env.TELEGRAM_CHAT_ID
            );
        }
        // FORWARD_MAP（worker 变量）：无 D1 规则时同样生效——复制内容发给配置的目标邮箱
        const copyTargetsLegacy = parseForwardMap(env)[envelopeTo];
        if (copyTargetsLegacy?.length && !isSpoofLegacy) {
            await sendForwardCopies(env, base, envelopeTo, copyTargetsLegacy);
        }
        console.log("Email stored successfully:", {
            id: res.id,
            messageId: res.messageId,
            from: res.fromAddress,
            to: res.toAddress,
            emailType: res.emailType,
            category: res.category,
        });
    } catch (e) {
        console.error("Failed to store email:", e);
        throw e;
    }
}
