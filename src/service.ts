// daily tasks logic
// shared by entrypoints of cloudflare worker, aws lambda and so on

import crypto from 'node:crypto';

export interface loginPayload {
    account_name: string;
    passwd: string;
    source?: string;
    encryptKey: string;
}

export interface taskConfig {
    encryptKey: string;
}

interface loginResponse {
    data?: {
        account?: {
            token?: string;
        };
    };
}

interface communityResponse {
    data: {
        list: {
            topic_id: number;
        }[];
    };
}

function encryptData(t: string, key: string): string {
    const iv = key;

    const cipher = crypto.createCipheriv(
        'aes-128-cbc',
        Buffer.from(key, 'utf8'),
        Buffer.from(iv, 'utf8')
    );

    let encrypted = cipher.update(t, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const base64 = Buffer.from(encrypted, 'hex').toString('base64');

    const result = base64
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');

    return result;
}

async function delay(ms: number): Promise<void> {
    return new Promise(function (resolve: () => void): void {
        setTimeout(resolve, ms);
    });
}

// 响应正文、Message 和原始异常都可能含有凭据。日志只使用固定操作名和数字状态码。
function responseCode(result: unknown): number | undefined {
    const code = (result as { Code?: unknown } | null)?.Code;
    if (typeof code !== 'number' && typeof code !== 'string') return;
    if (/^-?\d{1,6}$/.test(String(code))) return Number(code);
}

class CommunityError extends Error {}

function logTaskError(error: unknown): void {
    console.error(error instanceof CommunityError ? error.message : 'Community request failed');
}

async function requestJson(action: string, url: string, options?: RequestInit): Promise<unknown> {
    let response: Response;
    try {
        response = await fetch(url, options);
    } catch {
        throw new CommunityError(`${action} request failed`);
    }
    if (!response.ok) {
        throw new CommunityError(`${action} failed (HTTP ${response.status})`);
    }
    try {
        return await response.json();
    } catch {
        throw new CommunityError(`${action} failed (invalid JSON)`);
    }
}

async function runTask(action: string, url: string, options: RequestInit): Promise<void> {
    const code = responseCode(await requestJson(action, url, options));
    if (code === 0) {
        console.log(`${action} success`);
    } else {
        console.error(`${action} failed (Code ${code ?? 'unknown'})`);
    }
}

// 登录，然后提取出 jwt
async function Login(payload: loginPayload): Promise<string> {
    // 检查是否是邮箱
    if (payload.account_name.indexOf('@') === -1) {
        payload.source = 'phone';
    } else {
        payload.source = 'mail';
    }

    // 加密账号和密码
    const encryptedPayload = {
        account_name: encryptData(payload.account_name, payload.encryptKey),
        passwd: encryptData(payload.passwd, payload.encryptKey),
        source: payload.source
    };

    const result = await requestJson('Login', 'https://gf2-bbs-api.exiliumgf.com/login/account', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(encryptedPayload)
    }) as loginResponse | null;
    const code = responseCode(result);
    if (code !== 0) {
        throw new CommunityError(`Login failed (Code ${code ?? 'unknown'})`);
    }
    const token = result?.data?.account?.token;
    if (typeof token !== 'string' || !token.trim()) {
        throw new CommunityError('Login failed (missing token)');
    }
    console.log('Login success');
    return token;
}

interface exchangeRequestBody {
    exchange_id: number;
}

// 兑换物品
async function ExchangeItem(exchange_id: number, token: string): Promise<void> {
    const requestBody: exchangeRequestBody = {
        exchange_id: exchange_id,
    };

    try {
        await runTask('Exchange item', 'https://gf2-bbs-api.exiliumgf.com/community/item/exchange', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': token
            },
            body: JSON.stringify(requestBody)
        });
    } catch (error) {
        logTaskError(error);
    }
}

// 每日签到
// 社区经验*55、社区积分*40、情报拼图*10
async function SignIn(token: string): Promise<void> {
    const requestBody = {};

    try {
        await runTask('Sign in', 'https://gf2-bbs-api.exiliumgf.com/community/task/common_sign_in', {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
                'Content-Type': 'application/json',
                'Authorization': token,
                'Referer': 'https://gf2-bbs.exiliumgf.com/'
            },
            body: JSON.stringify(requestBody)
        });
    } catch (error) {
        logTaskError(error);
    }
}

// 获取最新发布的帖子列表，只返回前3个帖子的 ID
async function GetTopicList(): Promise<number[]> {
    try {
        const data = await requestJson(
            'Topic list', 'https://gf2-bbs-api.exiliumgf.com/community/topic/list?sort_type=2'
        ) as communityResponse;
        return data.data.list.slice(0, 3).map(item => item.topic_id);
    } catch (error) {
        logTaskError(error);
        return [];
    }
}

// 查看帖子，点赞和分享
// 获得 40+40+40 社区积分
async function TopicHandle(topic_id: number, token: string): Promise<void> {
    const options = {
        method: 'GET',
        headers: { 'Authorization': token }
    };

    try {
        const base = 'https://gf2-bbs-api.exiliumgf.com/community/topic';
        const topic = `${topic_id}?id=${topic_id}`;
        await runTask('View topic', `${base}/${topic}`, options);
        await runTask('Like topic', `${base}/like/${topic}`, options);
        await runTask('Share topic', `${base}/share/${topic}`, options);
    } catch (error) {
        logTaskError(error);
    }
}

export async function DailyTask(userPayload: loginPayload): Promise<void> {
    console.log('Start daily tasks');
    // 登录失败时中止任务，让调用方和 GitHub Actions 收到失败状态。
    const [jwtToken, topicList] = await Promise.all([Login(userPayload), GetTopicList()]);

    await Promise.all([
        SignIn(jwtToken),
        ...topicList.map(element => TopicHandle(element, jwtToken))
    ]);

    // 请求过快会报 429，每次兑换间隔 1 秒。
    for (const id of [1, 1, 2, 3, 4, 5, 7, 8]) {
        await ExchangeItem(id, jwtToken);
        await delay(1000);
    }
}
