// Canopy-Server/src/config.mjs
// Environment configuration and persistent server settings (settings table, key server_config).

import {
    DEFAULT_SETTINGS,
    LIMITS,
    SENSITIVE_ACTIONS,
} from './protocol.mjs';

function parseBool(value) {
    if (typeof value === 'boolean') return value;
    const text = String(value ?? '').trim().toLowerCase();
    return ['1', 'true', 'yes', 'on'].includes(text);
}

function parseList(value) {
    if (Array.isArray(value)) {
        return value.map((item) => String(item ?? '').trim()).filter(Boolean);
    }
    return String(value ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
}

/** Max characters for each language of the user agreement. */
export const USER_AGREEMENT_MAX_CHARS = 10000;

/**
 * Built-in default User Agreement shown at account registration.
 * Used whenever the stored settings have no customized text; admins override
 * it via the userAgreement setting ({ zh?, en? }).
 */
export const DEFAULT_USER_AGREEMENT = Object.freeze({
    zh: '本服务器由运营者自建，注册账号即表示你已阅读并同意以下条款：\n'
        + '1. 仅将本服务用于合法用途，不发布违法违规、侵犯他人权益的内容；\n'
        + '2. 房间聊天、私信与昵称等内容由服务器存储，用于房间功能与滥用审核；管理员可在管理面板查看并删除违规内容；\n'
        + '3. 在房间内播放的音乐及其版权责任由使用者自行承担，本服务不存储、不转发任何音频；\n'
        + '4. 管理员可依上述条款封禁或删除违规账号；\n'
        + '5. 你的账号数据（用户名、昵称、好友、歌单、历史记录）存储在本服务器上，离开前请自行导出备份。',
    en: 'This server is self-hosted by its operator. By registering an account you confirm that you have read and agree to the following terms:\n'
        + '1. Use this service only for lawful purposes; do not post content that is illegal or infringes the rights of others;\n'
        + '2. Room chat, direct messages, nicknames and similar content are stored on the server for room functionality and abuse review; administrators may view and delete content that violates these terms from the admin panel;\n'
        + '3. Responsibility for the music played in rooms and its copyright lies entirely with the users who play it; this service does not store or forward any audio;\n'
        + '4. Administrators may ban or delete accounts that violate the terms above;\n'
        + '5. Your account data (username, nickname, friends, playlists and history) is stored on this server; export a backup before leaving.',
});

/**
 * Read runtime configuration from environment variables.
 * @param {Record<string, string | undefined>} env
 */
export function loadConfig(env = process.env) {
    const source = env || {};
    const parsedPort = Number.parseInt(source.CANOPY_PORT ?? '', 10);
    const port = Number.isFinite(parsedPort) && parsedPort >= 0 && parsedPort <= 65535
        ? parsedPort
        : LIMITS.DEFAULT_PORT;
    return {
        port,
        dataDir: source.CANOPY_DATA_DIR || './data',
        publicUrl: String(source.CANOPY_PUBLIC_URL || '').trim().replace(/\/+$/, ''),
        admins: parseList(source.CANOPY_ADMINS),
        adminIps: parseList(source.CANOPY_ADMIN_IPS),
        trustProxy: parseBool(source.CANOPY_TRUST_PROXY),
    };
}

class SettingsError extends Error {
    constructor(message, code = 'invalid-arguments') {
        super(message);
        this.name = 'SettingsError';
        this.code = code;
    }
}

function cloneSettings(value) {
    return {
        registrationOpen: value.registrationOpen,
        defaultMaxMembers: value.defaultMaxMembers,
        defaultAllowMemberPlayback: value.defaultAllowMemberPlayback,
        defaultAllowMemberQueue: value.defaultAllowMemberQueue,
        defaultIsPublic: value.defaultIsPublic,
        sensitiveWords: value.sensitiveWords.map((item) => ({ word: item.word, action: item.action })),
        userAgreement: { zh: value.userAgreement.zh, en: value.userAgreement.en },
        userAgreementUpdatedAt: value.userAgreementUpdatedAt,
    };
}

function defaultSettings() {
    return {
        registrationOpen: DEFAULT_SETTINGS.registrationOpen,
        defaultMaxMembers: DEFAULT_SETTINGS.defaultMaxMembers,
        defaultAllowMemberPlayback: DEFAULT_SETTINGS.defaultAllowMemberPlayback,
        defaultAllowMemberQueue: DEFAULT_SETTINGS.defaultAllowMemberQueue,
        defaultIsPublic: DEFAULT_SETTINGS.defaultIsPublic,
        sensitiveWords: DEFAULT_SETTINGS.sensitiveWords.map((item) => ({ ...item })),
        userAgreement: { zh: DEFAULT_USER_AGREEMENT.zh, en: DEFAULT_USER_AGREEMENT.en },
        userAgreementUpdatedAt: null,
    };
}

/**
 * Validate a userAgreement patch and merge it over the current agreement.
 * Missing zh/en keys keep the current text; an empty string resets that
 * language back to the built-in default text.
 */
function mergeUserAgreementPatch(input, current) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new SettingsError('userAgreement must be an object with optional zh/en strings');
    }
    const merged = { zh: current.zh, en: current.en };
    for (const lang of ['zh', 'en']) {
        if (!(lang in input)) continue;
        const text = input[lang];
        if (typeof text !== 'string') {
            throw new SettingsError(`userAgreement.${lang} must be a string`);
        }
        if (text.length > USER_AGREEMENT_MAX_CHARS) {
            throw new SettingsError(
                `userAgreement.${lang} is too long (max ${USER_AGREEMENT_MAX_CHARS} chars)`,
                'payload-too-large',
            );
        }
        merged[lang] = text === '' ? DEFAULT_USER_AGREEMENT[lang] : text;
    }
    return merged;
}

function normalizeSensitiveWords(input) {
    if (!Array.isArray(input)) {
        throw new SettingsError('sensitiveWords must be an array');
    }
    if (input.length > 2000) {
        throw new SettingsError('Too many sensitive words (max 2000)', 'payload-too-large');
    }
    const seen = new Map();
    for (const raw of input) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new SettingsError('Each sensitive word must be { word, action }');
        }
        if (typeof raw.word !== 'string') {
            throw new SettingsError('Sensitive word must be a string');
        }
        const word = raw.word.trim();
        if (!word || word.length > 100) {
            throw new SettingsError('Sensitive word length must be 1..100');
        }
        const action = raw.action === 'block' || raw.action === 'mask' ? raw.action : null;
        if (!SENSITIVE_ACTIONS.includes(action)) {
            throw new SettingsError("Sensitive word action must be 'block' or 'mask'");
        }
        seen.set(word.toLowerCase(), { word, action });
    }
    return [...seen.values()];
}

const FORMAT_CHARS_G = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;
const MARKS_OR_FORMAT = /^[\p{M}\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]$/u;

/** Normalize text for sensitive matching: NFKC, strip zero-width/format chars, lowercase. */
function normalizeSensitiveText(value) {
    return String(value ?? '')
        .normalize('NFKC')
        .replace(FORMAT_CHARS_G, '')
        .toLowerCase()
        .replace(FORMAT_CHARS_G, '');
}

/**
 * Build a normalized copy of the original text plus maps from each normalized
 * UTF-16 unit back to its original [start, end) span. Bases are grouped with
 * following combining marks / format chars so NFKC composition and stripping
 * keep a stable mapping.
 */
function buildNormalizedText(original) {
    const text = String(original ?? '');
    let normalized = '';
    const startMap = [];
    const endMap = [];
    let index = 0;
    while (index < text.length) {
        const start = index;
        const firstCodePoint = text.codePointAt(index);
        const firstChar = String.fromCodePoint(firstCodePoint);
        index += firstChar.length;
        let segment = firstChar;
        while (index < text.length) {
            const nextCodePoint = text.codePointAt(index);
            const nextChar = String.fromCodePoint(nextCodePoint);
            if (!MARKS_OR_FORMAT.test(nextChar)) break;
            segment += nextChar;
            index += nextChar.length;
        }
        const normalizedSegment = normalizeSensitiveText(segment);
        for (let unit = 0; unit < normalizedSegment.length; unit += 1) {
            startMap.push(start);
            endMap.push(index);
        }
        normalized += normalizedSegment;
    }
    return { normalized, startMap, endMap };
}

function compileSensitiveMatcher(rules) {
    const compiled = [];
    for (const rule of rules || []) {
        const normalized = normalizeSensitiveText(rule.word);
        if (!normalized) continue;
        compiled.push({
            word: rule.word,
            normalized,
            action: rule.action === 'mask' ? 'mask' : 'block',
        });
    }
    return compiled;
}

/** Merge overlapping intervals (touching intervals remain separate). */
function mergeIntervals(spans) {
    if (!spans.length) return [];
    const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [{ start: sorted[0].start, end: sorted[0].end }];
    for (let i = 1; i < sorted.length; i += 1) {
        const current = merged[merged.length - 1];
        const next = sorted[i];
        if (next.start < current.end) {
            if (next.end > current.end) current.end = next.end;
        } else {
            merged.push({ start: next.start, end: next.end });
        }
    }
    return merged;
}

/** Subtract blocker intervals from base intervals. */
function subtractIntervals(bases, blockers) {
    if (!bases.length) return [];
    if (!blockers.length) return bases;
    const output = [];
    for (const base of bases) {
        let segments = [{ start: base.start, end: base.end }];
        for (const block of blockers) {
            const next = [];
            for (const segment of segments) {
                if (block.end <= segment.start || block.start >= segment.end) {
                    next.push(segment);
                    continue;
                }
                if (block.start > segment.start) next.push({ start: segment.start, end: block.start });
                if (block.end < segment.end) next.push({ start: block.end, end: segment.end });
            }
            segments = next;
            if (!segments.length) break;
        }
        output.push(...segments);
    }
    return output;
}

function mapLoadedSettings(stored) {
    const defaults = defaultSettings();
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return defaults;
    const merged = { ...defaults };
    if (typeof stored.registrationOpen === 'boolean') merged.registrationOpen = stored.registrationOpen;
    if (Number.isInteger(stored.defaultMaxMembers)
        && stored.defaultMaxMembers >= LIMITS.MAX_MEMBERS_MIN
        && stored.defaultMaxMembers <= LIMITS.MAX_MEMBERS_MAX) {
        merged.defaultMaxMembers = stored.defaultMaxMembers;
    }
    if (typeof stored.defaultAllowMemberPlayback === 'boolean') merged.defaultAllowMemberPlayback = stored.defaultAllowMemberPlayback;
    if (typeof stored.defaultAllowMemberQueue === 'boolean') merged.defaultAllowMemberQueue = stored.defaultAllowMemberQueue;
    if (typeof stored.defaultIsPublic === 'boolean') merged.defaultIsPublic = stored.defaultIsPublic;
    if (Array.isArray(stored.sensitiveWords)) {
        try {
            merged.sensitiveWords = normalizeSensitiveWords(stored.sensitiveWords);
        } catch {
            merged.sensitiveWords = defaults.sensitiveWords;
        }
    }
    if (stored.userAgreement && typeof stored.userAgreement === 'object' && !Array.isArray(stored.userAgreement)) {
        const agreement = { ...defaults.userAgreement };
        for (const lang of ['zh', 'en']) {
            const text = stored.userAgreement[lang];
            if (typeof text === 'string' && text && text.length <= USER_AGREEMENT_MAX_CHARS) agreement[lang] = text;
        }
        merged.userAgreement = agreement;
    }
    if (typeof stored.userAgreementUpdatedAt === 'number'
        && Number.isFinite(stored.userAgreementUpdatedAt)
        && stored.userAgreementUpdatedAt >= 0) {
        merged.userAgreementUpdatedAt = stored.userAgreementUpdatedAt;
    }
    return merged;
}

/**
 * Persistent server settings with in-memory cache and sensitive-word processor.
 * @param {{ db: import('node:sqlite').DatabaseSync, config?: object, log?: object }} deps
 */
export function createSettings({ db, config, log } = {}) {
    const SETTINGS_KEY = 'server_config';
    let state = defaultSettings();
    let matcher = compileSensitiveMatcher(state.sensitiveWords);

    const loadRow = () => {
        try {
            const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTINGS_KEY);
            if (row && typeof row.value === 'string') {
                state = mapLoadedSettings(JSON.parse(row.value));
            }
        } catch (error) {
            log?.warn?.('[canopy] failed to load settings, using defaults', error);
            state = defaultSettings();
        }
        matcher = compileSensitiveMatcher(state.sensitiveWords);
    };
    loadRow();

    const persist = () => {
        const value = JSON.stringify(state);
        const now = Date.now();
        db.prepare(
            'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) '
            + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        ).run(SETTINGS_KEY, value, now);
    };

    const get = () => cloneSettings(state);

    const update = (patch = {}) => {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw new SettingsError('Settings patch must be an object');
        }
        const next = cloneSettings(state);
        if ('registrationOpen' in patch) {
            if (typeof patch.registrationOpen !== 'boolean') {
                throw new SettingsError('registrationOpen must be a boolean');
            }
            next.registrationOpen = patch.registrationOpen;
        }
        if ('defaultMaxMembers' in patch) {
            const value = patch.defaultMaxMembers;
            if (!Number.isInteger(value) || value < LIMITS.MAX_MEMBERS_MIN || value > LIMITS.MAX_MEMBERS_MAX) {
                throw new SettingsError(
                    `defaultMaxMembers must be an integer ${LIMITS.MAX_MEMBERS_MIN}..${LIMITS.MAX_MEMBERS_MAX}`,
                    'invalid-max-members',
                );
            }
            next.defaultMaxMembers = value;
        }
        for (const key of ['defaultAllowMemberPlayback', 'defaultAllowMemberQueue', 'defaultIsPublic']) {
            if (key in patch) {
                if (typeof patch[key] !== 'boolean') {
                    throw new SettingsError(`${key} must be a boolean`);
                }
                next[key] = patch[key];
            }
        }
        if ('sensitiveWords' in patch) {
            next.sensitiveWords = normalizeSensitiveWords(patch.sensitiveWords);
        }
        if ('userAgreement' in patch) {
            const agreement = mergeUserAgreementPatch(patch.userAgreement, next.userAgreement);
            // Record when the agreement content actually changed (empty strings
            // resetting a language back to the default count as a change).
            if (agreement.zh !== next.userAgreement.zh || agreement.en !== next.userAgreement.en) {
                next.userAgreementUpdatedAt = Date.now();
            }
            next.userAgreement = agreement;
        }
        state = next;
        persist();
        matcher = compileSensitiveMatcher(state.sensitiveWords);
        return get();
    };

    /**
     * Apply sensitive-word rules to a piece of user text.
     * Matching is NFKC-normalized, lowercased and ignores zero-width/format chars;
     * every overlapping rule is evaluated and block takes priority over mask.
     * @param {string} text
     * @returns {{ blocked: boolean, text: string, matched: boolean, words: string[] }}
     */
    const applySensitive = (text) => {
        const original = typeof text === 'string' ? text : String(text ?? '');
        if (!matcher.length || !original) {
            return { blocked: false, text: original, matched: false, words: [] };
        }
        const { normalized, startMap, endMap } = buildNormalizedText(original);
        if (!normalized) {
            return { blocked: false, text: original, matched: false, words: [] };
        }
        const maskSpans = [];
        const blockSpans = [];
        const matchedWords = new Set();
        for (const rule of matcher) {
            const needle = rule.normalized;
            if (!needle || needle.length > normalized.length) continue;
            let from = 0;
            while (from <= normalized.length - needle.length) {
                const at = normalized.indexOf(needle, from);
                if (at < 0) break;
                matchedWords.add(rule.word);
                const span = { start: at, end: at + needle.length };
                if (rule.action === 'block') blockSpans.push(span);
                else maskSpans.push(span);
                from = at + 1; // allow overlapping occurrences of the same rule
            }
        }
        const mergedBlock = mergeIntervals(blockSpans);
        const mergedMask = mergeIntervals(maskSpans);
        const effectiveMask = mergedBlock.length
            ? subtractIntervals(mergedMask, mergedBlock)
            : mergedMask;
        let masked = original;
        if (effectiveMask.length) {
            const originalSpans = [];
            for (const span of effectiveMask) {
                const start = startMap[span.start];
                const end = endMap[span.end - 1];
                if (start === undefined || end === undefined || end <= start) continue;
                originalSpans.push({ start, end });
            }
            const mergedOriginal = mergeIntervals(originalSpans);
            if (mergedOriginal.length) {
                let out = '';
                let cursor = 0;
                for (const span of mergedOriginal) {
                    if (span.end <= cursor) continue;
                    if (span.start > cursor) out += original.slice(cursor, span.start);
                    out += '***';
                    cursor = span.end;
                }
                out += original.slice(cursor);
                masked = out;
            }
        }
        return {
            blocked: mergedBlock.length > 0,
            text: masked,
            matched: matchedWords.size > 0,
            words: [...matchedWords],
        };
    };

    return { get, update, applySensitive };
}
