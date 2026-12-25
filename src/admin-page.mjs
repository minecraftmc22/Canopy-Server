// Canopy-Server/src/admin-page.mjs
// Built-in zero-build admin panel HTML: inline CSS and vanilla JS, no external assets.

function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * renderAdminPage({ publicUrl }) -> complete HTML document string.
 */
export function renderAdminPage({ publicUrl = '' } = {}) {
    const safePublicUrl = escapeHtml(publicUrl || '');
    const html = String.raw`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Canopy 管理面板</title>
<style>
*, *::before, *::after { box-sizing: border-box; }
:root {
    --bg: #0d1117;
    --panel: #161b22;
    --panel-2: #1c2430;
    --border: #263041;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #7c9cff;
    --accent-2: #4f7cff;
    --ok: #3fb950;
    --warn: #d29922;
    --danger: #f85149;
    --radius: 10px;
}
html, body { margin: 0; padding: 0; min-height: 100%; }
body {
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
    font-size: 14px;
    line-height: 1.5;
}
.hidden { display: none !important; }
h1, h2, h3, h4 { margin: 0 0 10px; font-weight: 600; }
h2 { font-size: 18px; }
h3 { font-size: 15px; }
h4 { font-size: 14px; color: var(--muted); margin-top: 18px; }
p { margin: 0 0 10px; }
a { color: var(--accent); }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Courier New", monospace; font-size: 12px; }
.hint { color: var(--muted); font-size: 12px; }
.strong { font-weight: 600; }
.spacer { flex: 1 1 auto; }

/* login */
.login-wrap {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: radial-gradient(circle at 20% 10%, rgba(124, 156, 255, 0.18), transparent 45%),
        radial-gradient(circle at 85% 80%, rgba(63, 185, 80, 0.10), transparent 40%),
        var(--bg);
}
.login-card {
    width: 100%;
    max-width: 400px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 28px;
    box-shadow: 0 24px 70px rgba(0, 0, 0, 0.45);
}
.login-logo {
    width: 42px;
    height: 42px;
    border-radius: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 20px;
    color: #fff;
    background: linear-gradient(135deg, var(--accent), var(--accent-2));
    margin-bottom: 14px;
}
.login-card h1 { font-size: 22px; margin-bottom: 6px; }
.login-note { margin-top: 16px; margin-bottom: 0; }

/* layout */
.topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 20px;
    background: rgba(13, 17, 23, 0.92);
    border-bottom: 1px solid var(--border);
    backdrop-filter: blur(8px);
}
.brand { font-weight: 700; font-size: 16px; letter-spacing: 0.2px; }
.server { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 42vw; }
.who { color: var(--muted); font-size: 13px; }
.tabs {
    display: flex;
    gap: 4px;
    padding: 10px 20px 0;
    border-bottom: 1px solid var(--border);
    overflow-x: auto;
    background: var(--bg);
}
.tab {
    appearance: none;
    border: 0;
    background: transparent;
    color: var(--muted);
    padding: 9px 13px;
    border-radius: 8px 8px 0 0;
    cursor: pointer;
    font-size: 14px;
    white-space: nowrap;
    border-bottom: 2px solid transparent;
}
.tab:hover { color: var(--text); background: rgba(124, 156, 255, 0.08); }
.tab.active { color: var(--text); border-bottom-color: var(--accent); background: rgba(124, 156, 255, 0.10); }
.main { padding: 20px; max-width: 1500px; margin: 0 auto; }
.tab-panel { display: none; }
.tab-panel.active { display: block; animation: fadeIn 0.15s ease; }
@keyframes fadeIn { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: none; } }
.panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px; }
.panel-head h2 { margin: 0; }

/* controls */
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.field { display: block; margin-bottom: 12px; color: var(--muted); font-size: 13px; }
.field .input { margin-top: 5px; }
.input, select.input, textarea {
    background: #0b1016;
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 8px;
    padding: 7px 10px;
    font-size: 13px;
    outline: none;
    min-width: 0;
}
.input:focus, textarea:focus { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(124, 156, 255, 0.18); }
textarea { width: 100%; resize: vertical; min-height: 74px; font-family: inherit; }
.small-input { width: 88px; }
.btn {
    appearance: none;
    border: 1px solid var(--accent-2);
    background: linear-gradient(180deg, var(--accent), var(--accent-2));
    color: #fff;
    padding: 7px 13px;
    border-radius: 8px;
    font-size: 13px;
    cursor: pointer;
    white-space: nowrap;
}
.btn:hover { filter: brightness(1.08); }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn.ghost { background: transparent; border-color: var(--border); color: var(--text); }
.btn.ghost:hover { border-color: var(--accent); color: var(--accent); }
.btn.danger { background: transparent; border-color: var(--danger); color: var(--danger); }
.btn.danger:hover { background: rgba(248, 81, 73, 0.12); }
.btn.small { padding: 4px 8px; font-size: 12px; border-radius: 6px; }
.btn.block { width: 100%; padding: 10px; font-size: 14px; }
.form-error { color: #ffb4ae; background: rgba(248, 81, 73, 0.12); border: 1px solid rgba(248, 81, 73, 0.35); border-radius: 8px; padding: 8px 10px; margin-bottom: 12px; font-size: 13px; }
.form-row { margin-bottom: 8px; }
.check { display: flex; align-items: center; gap: 8px; margin: 10px 0; color: var(--text); cursor: pointer; }
.check input { width: 16px; height: 16px; accent-color: var(--accent); }

/* cards */
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 12px; }
.stat-card { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px; }
.stat-label { color: var(--muted); font-size: 12px; margin-bottom: 6px; }
.stat-value { font-size: 26px; font-weight: 700; line-height: 1.1; font-variant-numeric: tabular-nums; }
.meta { color: var(--muted); font-size: 12px; margin-bottom: 16px; }
.grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.subgrid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; align-items: start; }
.card { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px; min-width: 0; }
.card h3 { margin-bottom: 10px; }
.config-card { max-width: 620px; }
.list { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
.list-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel-2); }

/* tables */
.table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: var(--radius); background: var(--panel); }
.table { width: 100%; border-collapse: collapse; min-width: 640px; }
.table th, .table td { padding: 9px 10px; text-align: left; border-bottom: 1px solid var(--border); vertical-align: top; font-size: 13px; }
.table th { color: var(--muted); font-weight: 600; font-size: 12px; background: rgba(255, 255, 255, 0.02); white-space: nowrap; }
.table tr:last-child td { border-bottom: 0; }
.table tbody tr:hover { background: rgba(124, 156, 255, 0.04); }
.table td.empty { text-align: center; color: var(--muted); padding: 24px; }
.actions { display: flex; flex-wrap: wrap; gap: 5px; }
.detail-cell { max-width: 320px; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; color: #b9c6d8; }
.msg-text { max-width: 360px; word-break: break-word; }
.pager { display: flex; align-items: center; justify-content: center; gap: 12px; margin-top: 12px; color: var(--muted); font-size: 13px; }
.badge { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 11px; border: 1px solid var(--border); color: var(--muted); white-space: nowrap; }
.badge.ok { color: var(--ok); border-color: rgba(63, 185, 80, 0.4); background: rgba(63, 185, 80, 0.10); }
.badge.danger { color: var(--danger); border-color: rgba(248, 81, 73, 0.4); background: rgba(248, 81, 73, 0.10); }
.badge.warn { color: var(--warn); border-color: rgba(210, 153, 34, 0.4); background: rgba(210, 153, 34, 0.10); }
.badge.accent { color: var(--accent); border-color: rgba(124, 156, 255, 0.4); background: rgba(124, 156, 255, 0.10); }
.badge.muted { color: var(--muted); }

/* content tab */
.avatar-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 10px; }
.avatar-card { display: flex; align-items: center; gap: 10px; padding: 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel-2); }
.avatar-img { width: 40px; height: 40px; border-radius: 50%; object-fit: cover; background: #0b1016; flex: 0 0 auto; }
.avatar-meta { min-width: 0; flex: 1 1 auto; }
.avatar-meta .strong, .avatar-meta .hint { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.announcement-item { padding: 9px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel-2); margin-bottom: 8px; }
.sensitive-row { display: flex; gap: 6px; margin-bottom: 6px; }
.sensitive-row .input:first-child { flex: 1 1 auto; }
.msg-line { padding: 5px 0; border-bottom: 1px dashed var(--border); font-size: 13px; word-break: break-word; }
.msg-line:last-child { border-bottom: 0; }
#ips-list { margin-top: 10px; }
#ips-list .table-wrap { border: 0; background: transparent; }
#ips-list .table { min-width: 520px; }

/* modal */
.modal { position: fixed; inset: 0; z-index: 50; background: rgba(0, 0, 0, 0.62); display: flex; align-items: center; justify-content: center; padding: 18px; }
.modal-box { width: 100%; max-width: 900px; max-height: 90vh; overflow: auto; background: var(--panel); border: 1px solid var(--border); border-radius: 14px; box-shadow: 0 24px 80px rgba(0, 0, 0, 0.55); }
.modal-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 14px 16px; border-bottom: 1px solid var(--border); position: sticky; top: 0; background: var(--panel); z-index: 1; }
.modal-head h3 { margin: 0; }
.modal-body { padding: 16px; }
.detail-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 8px 18px; margin-bottom: 12px; }
.detail-row { display: flex; gap: 8px; padding: 5px 0; border-bottom: 1px dashed var(--border); }
.detail-label { color: var(--muted); width: 110px; flex: 0 0 auto; font-size: 12px; }
.detail-value { word-break: break-word; }
.action-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 12px 0; padding: 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel-2); }
.inline-field { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; }
.secret { font-size: 20px; letter-spacing: 1px; padding: 12px; border-radius: 8px; background: #0b1016; border: 1px solid var(--border); color: var(--accent); user-select: all; }
.json { max-height: 220px; overflow: auto; padding: 10px; border-radius: 8px; background: #0b1016; border: 1px solid var(--border); font-size: 12px; white-space: pre-wrap; word-break: break-word; }

/* logs */
.logs { margin: 0; padding: 14px; border: 1px solid var(--border); border-radius: var(--radius); background: #080c11; color: #c9d4e2; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.55; overflow: auto; max-height: 70vh; white-space: pre-wrap; word-break: break-word; }

/* toast */
.toast {
    position: fixed;
    right: 18px;
    bottom: 18px;
    z-index: 80;
    max-width: min(420px, calc(100vw - 36px));
    padding: 10px 14px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--panel-2);
    color: var(--text);
    box-shadow: 0 12px 34px rgba(0, 0, 0, 0.45);
    opacity: 0;
    transform: translateY(8px);
    pointer-events: none;
    transition: opacity 0.18s ease, transform 0.18s ease;
}
.toast.show { opacity: 1; transform: none; }
.toast.ok { border-color: rgba(63, 185, 80, 0.55); }
.toast.err { border-color: rgba(248, 81, 73, 0.65); }

@media (max-width: 900px) {
    .grid-2, .subgrid { grid-template-columns: 1fr; }
    .main { padding: 14px; }
    .topbar { padding: 10px 14px; }
    .tabs { padding: 8px 14px 0; }
    .server { max-width: 28vw; }
}
</style>
</head>
<body>

<div id="login-view" class="login-wrap">
    <div class="login-card">
        <div class="login-logo">C</div>
        <h1>Canopy 管理面板</h1>
        <p class="hint">管理员登录 · 服务器：<span data-server-url>__PUBLIC_URL__</span></p>
        <form id="login-form" autocomplete="off">
            <label class="field">用户名
                <input class="input" id="login-username" name="username" autocomplete="username" required style="width:100%" />
            </label>
            <label class="field">密码
                <input class="input" id="login-password" name="password" type="password" autocomplete="current-password" required style="width:100%" />
            </label>
            <div id="login-error" class="form-error hidden"></div>
            <button class="btn primary block" id="login-submit" type="submit">登录</button>
        </form>
        <p class="hint login-note">仅管理员账号可登录；会话令牌保存在本标签页 sessionStorage 中。</p>
    </div>
</div>

<div id="setup-view" class="login-wrap hidden">
    <div class="login-card">
        <div class="login-logo">C</div>
        <h1>初始化 Canopy Server</h1>
        <p class="hint">首次启动还没有任何账号：请在这里创建第一个管理员账号。完成后普通账号可在客户端注册，其他管理员由这里的管理面板授予。</p>
        <p id="setup-reserved" class="hint hidden"></p>
        <form id="setup-form" autocomplete="off">
            <label class="field">管理员用户名
                <input class="input" id="setup-username" name="username" autocomplete="username" required minlength="3" maxlength="20" pattern="[A-Za-z0-9_]{3,20}" style="width:100%" />
            </label>
            <label class="field">昵称（可选）
                <input class="input" id="setup-nickname" name="nickname" maxlength="32" style="width:100%" />
            </label>
            <label class="field">密码（至少 8 位）
                <input class="input" id="setup-password" name="password" type="password" autocomplete="new-password" required minlength="8" maxlength="128" style="width:100%" />
            </label>
            <label class="field">确认密码
                <input class="input" id="setup-confirm" name="confirm" type="password" autocomplete="new-password" required style="width:100%" />
            </label>
            <div id="setup-error" class="form-error hidden"></div>
            <button class="btn primary block" id="setup-submit" type="submit">创建管理员并进入后台</button>
        </form>
        <p class="hint login-note">如果服务端配置了 CANOPY_ADMINS，用户名需是其中之一；创建完成后此页面不会再出现。</p>
    </div>
</div>

<div id="app-view" class="hidden">
    <header class="topbar">
        <div class="brand">Canopy Admin</div>
        <div class="server" data-server-url>__PUBLIC_URL__</div>
        <div class="spacer"></div>
        <span class="who" id="admin-name"></span>
        <button class="btn ghost small" id="logout-btn" type="button">退出登录</button>
    </header>
    <nav class="tabs" id="tabs">
        <button class="tab active" type="button" data-tab="overview">概览</button>
        <button class="tab" type="button" data-tab="users">用户</button>
        <button class="tab" type="button" data-tab="rooms">房间</button>
        <button class="tab" type="button" data-tab="content">内容与公告</button>
        <button class="tab" type="button" data-tab="config">配置</button>
        <button class="tab" type="button" data-tab="audit">审计</button>
        <button class="tab" type="button" data-tab="logs">日志</button>
    </nav>
    <main class="main" id="tab-content">

        <section id="tab-overview" class="tab-panel active">
            <div class="panel-head">
                <h2>概览</h2>
                <button class="btn ghost small" id="stats-refresh" type="button">刷新</button>
            </div>
            <div class="cards" id="stat-cards"></div>
            <div class="meta" id="stats-meta"></div>
            <div class="grid-2">
                <div class="card">
                    <h3>数据备份</h3>
                    <div class="row">
                        <button class="btn" id="backup-create" type="button">立即备份</button>
                        <button class="btn ghost" id="backup-refresh" type="button">刷新列表</button>
                    </div>
                    <div id="backup-list" class="list"></div>
                </div>
                <div class="card">
                    <h3>导出数据</h3>
                    <div class="row">
                        <select class="input" id="export-type">
                            <option value="users">用户</option>
                            <option value="rooms">房间</option>
                            <option value="messages">消息</option>
                            <option value="audit">审计</option>
                            <option value="listen">收听记录</option>
                        </select>
                        <select class="input" id="export-format">
                            <option value="json">JSON</option>
                            <option value="csv">CSV</option>
                        </select>
                        <button class="btn" id="export-btn" type="button">导出下载</button>
                    </div>
                    <p class="hint" style="margin-top:10px">导出内容不包含密码哈希、房间密码或会话令牌。</p>
                </div>
            </div>
        </section>

        <section id="tab-users" class="tab-panel">
            <div class="panel-head">
                <h2>用户</h2>
                <form id="users-search" class="row">
                    <input class="input" id="users-query" placeholder="搜索用户名 / 昵称" />
                    <button class="btn" type="submit">搜索</button>
                </form>
            </div>
            <div class="table-wrap">
                <table class="table">
                    <thead><tr><th>用户</th><th>ID</th><th>状态</th><th>注册时间</th><th>封禁时间</th><th>操作</th></tr></thead>
                    <tbody id="users-body"></tbody>
                </table>
            </div>
            <div class="pager">
                <button class="btn ghost small" id="users-prev" type="button">上一页</button>
                <span id="users-page-info"></span>
                <button class="btn ghost small" id="users-next" type="button">下一页</button>
            </div>
        </section>

        <section id="tab-rooms" class="tab-panel">
            <div class="panel-head">
                <h2>房间</h2>
                <form id="rooms-search" class="row">
                    <select class="input" id="rooms-status">
                        <option value="all">全部</option>
                        <option value="active">活跃</option>
                        <option value="closed">已关闭</option>
                    </select>
                    <input class="input" id="rooms-query" placeholder="标题 / 房间码 / ID" />
                    <button class="btn" type="submit">搜索</button>
                </form>
            </div>
            <div class="table-wrap">
                <table class="table">
                    <thead><tr><th>房间</th><th>房主</th><th>人数</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead>
                    <tbody id="rooms-body"></tbody>
                </table>
            </div>
        </section>

        <section id="tab-content" class="tab-panel">
            <div class="subgrid">
                <div class="card" style="grid-column: 1 / -1">
                    <h3>消息检索</h3>
                    <div class="row" style="margin-bottom:10px">
                        <select class="input" id="msg-type">
                            <option value="all">全部</option>
                            <option value="chat">聊天消息</option>
                            <option value="dm">私信</option>
                        </select>
                        <input class="input" id="msg-query" placeholder="内容关键词" />
                        <input class="input" id="msg-room" placeholder="房间 ID" />
                        <input class="input" id="msg-user" placeholder="用户 ID" />
                        <button class="btn" id="msg-search" type="button">搜索</button>
                    </div>
                    <div class="table-wrap">
                        <table class="table">
                            <thead><tr><th>类型</th><th>用户</th><th>位置</th><th>内容</th><th>时间</th><th>操作</th></tr></thead>
                            <tbody id="messages-body"></tbody>
                        </table>
                    </div>
                </div>

                <div class="card">
                    <h3>系统公告</h3>
                    <div id="announcements-list"></div>
                    <div class="form-row" style="margin-top:10px">
                        <textarea id="announcement-text" maxlength="500" placeholder="公告内容（最多 500 字）"></textarea>
                    </div>
                    <div class="row">
                        <input class="input" id="announcement-expires" type="datetime-local" title="到期时间（可选）" />
                        <button class="btn" id="announcement-create" type="button">发布公告</button>
                        <button class="btn ghost" id="announcement-disable" type="button">关闭当前公告</button>
                    </div>
                </div>

                <div class="card">
                    <h3>头像审核</h3>
                    <div id="avatars-list" class="avatar-grid"></div>
                </div>

                <div class="card">
                    <h3>敏感词</h3>
                    <div id="sensitive-list"></div>
                    <div class="row" style="margin-top:10px">
                        <button class="btn ghost" id="sensitive-add" type="button">添加一行</button>
                        <button class="btn" id="sensitive-save" type="button">保存敏感词</button>
                    </div>
                </div>

                <div class="card">
                    <h3>IP / CIDR 封禁</h3>
                    <div class="row">
                        <input class="input" id="ip-cidr" placeholder="例如 1.2.3.4 或 1.2.3.0/24" />
                        <input class="input" id="ip-reason" placeholder="原因（可选）" />
                        <input class="input" id="ip-expires" type="datetime-local" title="到期时间（可选）" />
                        <button class="btn" id="ip-add" type="button">封禁</button>
                    </div>
                    <div id="ips-list"></div>
                </div>
            </div>
        </section>

        <section id="tab-config" class="tab-panel">
            <div class="card config-card">
                <h2>服务配置</h2>
                <label class="check"><input type="checkbox" id="cfg-registrationOpen" /> 开放注册</label>
                <label class="field">默认房间人数上限（2–50）
                    <input class="input" id="cfg-defaultMaxMembers" type="number" min="2" max="50" />
                </label>
                <label class="check"><input type="checkbox" id="cfg-defaultAllowMemberPlayback" /> 默认允许成员控制播放</label>
                <label class="check"><input type="checkbox" id="cfg-defaultAllowMemberQueue" /> 默认允许成员编辑队列</label>
                <label class="check"><input type="checkbox" id="cfg-defaultIsPublic" /> 默认公开房间</label>
                <div class="row" style="margin-top:14px">
                    <button class="btn" id="config-save" type="button">保存配置</button>
                </div>
                <div id="config-extra" class="hint" style="margin-top:14px"></div>
            </div>

            <div class="card config-card" style="margin-top:16px">
                <h2>用户协议</h2>
                <p class="hint">面向客户端展示的《用户协议》，中文与英文各限 10000 字符；某一语言留空将恢复为内置默认文本。</p>
                <label class="field">中文
                    <textarea id="cfg-agreement-zh" maxlength="10000" placeholder="《用户协议》中文内容" style="min-height:160px"></textarea>
                    <span class="hint" id="cfg-agreement-zh-count">0 / 10000</span>
                </label>
                <label class="field">English
                    <textarea id="cfg-agreement-en" maxlength="10000" placeholder="User Agreement (English)" style="min-height:160px"></textarea>
                    <span class="hint" id="cfg-agreement-en-count">0 / 10000</span>
                </label>
                <div class="row" style="margin-top:14px">
                    <button class="btn" id="agreement-save" type="button">保存协议</button>
                    <span class="hint" id="agreement-updated"></span>
                </div>
            </div>

            <div class="card config-card" style="margin-top:16px">
                <h2>隐私政策</h2>
                <p class="hint">面向客户端展示的《隐私政策》，中文与英文各限 10000 字符；某一语言留空将恢复为内置默认文本。</p>
                <label class="field">中文
                    <textarea id="cfg-privacy-zh" maxlength="10000" placeholder="《隐私政策》中文内容" style="min-height:160px"></textarea>
                    <span class="hint" id="cfg-privacy-zh-count">0 / 10000</span>
                </label>
                <label class="field">English
                    <textarea id="cfg-privacy-en" maxlength="10000" placeholder="Privacy Policy (English)" style="min-height:160px"></textarea>
                    <span class="hint" id="cfg-privacy-en-count">0 / 10000</span>
                </label>
                <div class="row" style="margin-top:14px">
                    <button class="btn" id="privacy-save" type="button">保存隐私政策</button>
                    <span class="hint" id="privacy-updated"></span>
                </div>
            </div>

            <div class="card config-card" style="margin-top:16px">
                <h2>免责声明</h2>
                <p class="hint">面向客户端展示的《免责声明》，中文与英文各限 10000 字符；某一语言留空将恢复为内置默认文本。</p>
                <label class="field">中文
                    <textarea id="cfg-disclaimer-zh" maxlength="10000" placeholder="《免责声明》中文内容" style="min-height:160px"></textarea>
                    <span class="hint" id="cfg-disclaimer-zh-count">0 / 10000</span>
                </label>
                <label class="field">English
                    <textarea id="cfg-disclaimer-en" maxlength="10000" placeholder="Disclaimer (English)" style="min-height:160px"></textarea>
                    <span class="hint" id="cfg-disclaimer-en-count">0 / 10000</span>
                </label>
                <div class="row" style="margin-top:14px">
                    <button class="btn" id="disclaimer-save" type="button">保存免责声明</button>
                    <span class="hint" id="disclaimer-updated"></span>
                </div>
            </div>
        </section>

        <section id="tab-audit" class="tab-panel">
            <div class="panel-head">
                <h2>审计日志</h2>
                <div class="row">
                    <input class="input" id="audit-action" placeholder="动作，如 user.ban" />
                    <input class="input" id="audit-admin" placeholder="管理员 ID" />
                    <button class="btn" id="audit-refresh" type="button">查询</button>
                </div>
            </div>
            <div class="table-wrap">
                <table class="table">
                    <thead><tr><th>时间</th><th>管理员</th><th>动作</th><th>目标</th><th>详情</th><th>IP</th></tr></thead>
                    <tbody id="audit-body"></tbody>
                </table>
            </div>
        </section>

        <section id="tab-logs" class="tab-panel">
            <div class="panel-head">
                <h2>运行日志</h2>
                <div class="row">
                    <select class="input" id="logs-limit">
                        <option value="100">最近 100 行</option>
                        <option value="300">最近 300 行</option>
                        <option value="500">最近 500 行</option>
                    </select>
                    <button class="btn" id="logs-refresh" type="button">刷新</button>
                </div>
            </div>
            <pre id="logs-output" class="logs">加载中...</pre>
        </section>

    </main>
</div>

<div id="modal" class="modal hidden">
    <div class="modal-box">
        <div class="modal-head">
            <h3 id="modal-title"></h3>
            <button class="btn ghost small" id="modal-close" type="button">关闭</button>
        </div>
        <div id="modal-body" class="modal-body"></div>
    </div>
</div>

<div id="toast" class="toast"></div>

<script>
(function () {
    'use strict';

    var TOKEN_KEY = 'canopy_admin_token';
    var USER_KEY = 'canopy_admin_user';
    var toastTimer = null;
    var state = {
        token: sessionStorage.getItem(TOKEN_KEY) || '',
        user: null,
        tab: 'overview',
        pollTimer: null,
        usersList: [],
        users: { page: 1, limit: 20, query: '', total: 0 },
        roomsList: [],
        roomDetail: null,
        config: null,
        sensitiveWords: [],
        backups: []
    };

    function $(selector, root) { return (root || document).querySelector(selector); }
    function $$(selector, root) { return Array.prototype.slice.call((root || document).querySelectorAll(selector)); }

    function esc(value) {
        if (value === null || value === undefined) return '';
        return String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function fmtTime(ms) {
        if (ms === null || ms === undefined || ms === '') return '-';
        var date = new Date(Number(ms));
        if (isNaN(date.getTime())) return String(ms);
        return date.toLocaleString('zh-CN', { hour12: false });
    }

    function fmtSize(bytes) {
        var n = Number(bytes);
        if (!isFinite(n) || n < 0) return '-';
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
        return (n / 1024 / 1024).toFixed(2) + ' MB';
    }

    function errText(code, fallback) {
        if (fallback) return fallback;
        var map = {
            'unauthorized': '未登录或登录已失效',
            'invalid-credentials': '用户名或密码错误',
            'not-admin': '该账号不是管理员',
            'ip-not-allowed': '当前 IP 不在管理员白名单内',
            'admin-protected': '受保护的管理员账号不能执行该操作',
            'not-found': '未找到对应记录',
            'invalid-arguments': '请求参数无效',
            'invalid-max-members': '人数上限需为 2 到 50 的整数',
            'room-not-found': '房间不存在',
            'rate-limited': '请求过于频繁，请稍后再试',
            'banned': '账号已被封禁'
        };
        if (code && map[code]) return map[code];
        return code || '请求失败';
    }

    function toast(message, kind) {
        var el = $('#toast');
        if (!el) return;
        el.textContent = message;
        el.className = 'toast show ' + (kind || 'info');
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { el.classList.remove('show'); }, 3400);
    }

    function loginError(message) {
        var el = $('#login-error');
        if (!el) return;
        if (message) {
            el.textContent = message;
            el.classList.remove('hidden');
        } else {
            el.textContent = '';
            el.classList.add('hidden');
        }
    }

    function handleApiError(err) {
        if (!err) return;
        if (err.message === 'unauthorized') return;
        toast(err.message || '操作失败', 'err');
    }

    function confirmAction(message) {
        return window.confirm(message);
    }

    function copyText(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(String(text)).then(function () {
                toast('已复制到剪贴板', 'ok');
            }, function () {
                toast('复制失败，请手动选择复制', 'err');
            });
        } else {
            toast('当前环境不支持自动复制，请手动选择复制', 'err');
        }
    }

    async function api(path, options) {
        options = options || {};
        var headers = Object.assign({}, options.headers || {});
        if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
        var body = options.body;
        if (body !== undefined && body !== null && typeof body !== 'string') {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(body);
        }
        var res;
        try {
            res = await fetch(path, { method: options.method || 'GET', headers: headers, body: body });
        } catch (err) {
            throw new Error('网络请求失败，请检查服务器连接');
        }
        var contentType = res.headers.get('content-type') || '';
        var payload = null;
        if (contentType.indexOf('application/json') >= 0) {
            try { payload = await res.json(); } catch (err) { payload = null; }
        } else {
            try { payload = await res.text(); } catch (err) { payload = null; }
        }
        if (res.status === 401) {
            clearSession();
            showLogin('登录已失效，请重新登录');
            throw new Error('unauthorized');
        }
        if (!res.ok || (payload && typeof payload === 'object' && payload.ok === false)) {
            var code = (payload && typeof payload === 'object' && payload.error) ? payload.error : ('HTTP ' + res.status);
            var serverMessage = (payload && typeof payload === 'object' && payload.message) ? payload.message : '';
            var error = new Error(errText(code, serverMessage));
            error.code = code;
            throw error;
        }
        return payload;
    }

    async function downloadFile(path, filename) {
        var res;
        try {
            res = await fetch(path, { headers: state.token ? { 'Authorization': 'Bearer ' + state.token } : {} });
        } catch (err) {
            throw new Error('下载失败，请检查服务器连接');
        }
        if (res.status === 401) {
            clearSession();
            showLogin('登录已失效，请重新登录');
            throw new Error('unauthorized');
        }
        if (!res.ok) {
            var code = 'HTTP ' + res.status;
            try {
                var data = await res.json();
                if (data && data.error) code = data.error;
            } catch (err) { /* ignore */ }
            throw new Error(errText(code, '下载失败'));
        }
        var blob = await res.blob();
        triggerDownload(blob, filename);
    }

    function triggerDownload(blob, filename) {
        var url = URL.createObjectURL(blob);
        var link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    }

    function clearSession() {
        stopPolling();
        state.token = '';
        state.user = null;
        try {
            sessionStorage.removeItem(TOKEN_KEY);
            sessionStorage.removeItem(USER_KEY);
        } catch (err) { /* ignore */ }
    }

    async function handleLogout() {
        var token = state.token;
        if (token) {
            try {
                await fetch('/api/logout', {
                    method: 'POST',
                    headers: { 'Authorization': 'Bearer ' + token },
                });
            } catch (err) {
                // Best-effort: still clear the local session when the server is unreachable.
            }
        }
        clearSession();
        showLogin('');
        toast('已退出登录', 'ok');
    }

    function showLogin(message) {
        stopPolling();
        var app = $('#app-view');
        var login = $('#login-view');
        var setup = $('#setup-view');
        if (app) app.classList.add('hidden');
        if (setup) setup.classList.add('hidden');
        if (login) login.classList.remove('hidden');
        loginError(message || '');
        var username = $('#login-username');
        if (username) {
            setTimeout(function () { try { username.focus(); } catch (err) { /* ignore */ } }, 0);
        }
    }

    function showApp() {
        var app = $('#app-view');
        var login = $('#login-view');
        var setup = $('#setup-view');
        if (login) login.classList.add('hidden');
        if (setup) setup.classList.add('hidden');
        if (app) app.classList.remove('hidden');
        var who = state.user && (state.user.username || state.user.nickname) ? (state.user.username || state.user.nickname) : '';
        var nameEl = $('#admin-name');
        if (nameEl) nameEl.textContent = who;
        switchTab(state.tab || 'overview');
    }

    function stopPolling() {
        if (state.pollTimer) {
            clearInterval(state.pollTimer);
            state.pollTimer = null;
        }
    }

    function startPolling() {
        stopPolling();
        if (!state.token) return;
        state.pollTimer = setInterval(function () {
            if (!state.token || state.tab !== 'overview') return;
            loadStats(true);
        }, 5000);
    }

    function switchTab(tab) {
        state.tab = tab;
        $$('.tab').forEach(function (btn) {
            btn.classList.toggle('active', btn.getAttribute('data-tab') === tab);
        });
        $$('.tab-panel').forEach(function (panel) {
            panel.classList.toggle('active', panel.id === 'tab-' + tab);
        });
        stopPolling();
        if (tab === 'overview') startPolling();
        if (tab === 'overview') {
            loadStats();
            loadBackups();
        } else if (tab === 'users') {
            loadUsers();
        } else if (tab === 'rooms') {
            loadRooms();
        } else if (tab === 'content') {
            loadContent();
        } else if (tab === 'config') {
            loadConfig();
        } else if (tab === 'audit') {
            loadAudit();
        } else if (tab === 'logs') {
            loadLogs();
        }
    }

    function openModal(title, html) {
        var titleEl = $('#modal-title');
        var bodyEl = $('#modal-body');
        var modal = $('#modal');
        if (titleEl) titleEl.textContent = title || '';
        if (bodyEl) bodyEl.innerHTML = html || '';
        if (modal) modal.classList.remove('hidden');
    }

    function closeModal() {
        var modal = $('#modal');
        var bodyEl = $('#modal-body');
        if (modal) modal.classList.add('hidden');
        if (bodyEl) bodyEl.innerHTML = '';
    }

    function detailRow(label, value) {
        return '<div class="detail-row"><span class="detail-label">' + esc(label) + '</span>'
            + '<span class="detail-value">' + esc(value === undefined || value === null || value === '' ? '-' : value) + '</span></div>';
    }

    async function handleLogin(event) {
        event.preventDefault();
        var username = $('#login-username').value.trim();
        var password = $('#login-password').value;
        if (!username || !password) {
            loginError('请输入用户名和密码');
            return;
        }
        var submit = $('#login-submit');
        if (submit) submit.disabled = true;
        loginError('');
        try {
            var res = await fetch('/api/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: username, password: password })
            });
            var data = null;
            try { data = await res.json(); } catch (err) { data = null; }
            if (!res.ok || !data || data.ok === false) {
                var code = data && data.error ? data.error : ('HTTP ' + res.status);
                throw new Error(errText(code, data && data.message ? data.message : ''));
            }
            if (!data.token) throw new Error('登录响应缺少 token');
            if (data.user && data.user.isAdmin === false) throw new Error('该账号不是管理员');
            state.token = data.token;
            state.user = data.user || null;
            try {
                sessionStorage.setItem(TOKEN_KEY, state.token);
                sessionStorage.setItem(USER_KEY, JSON.stringify(state.user || {}));
            } catch (err) { /* ignore */ }
            var passwordInput = $('#login-password');
            if (passwordInput) passwordInput.value = '';
            showApp();
        } catch (err) {
            loginError(err && err.message ? err.message : '登录失败');
        } finally {
            if (submit) submit.disabled = false;
        }
    }

    function setupError(message) {
        var el = $('#setup-error');
        if (!el) return;
        if (message) {
            el.textContent = message;
            el.classList.remove('hidden');
        } else {
            el.textContent = '';
            el.classList.add('hidden');
        }
    }

    function showSetup(info) {
        stopPolling();
        var app = $('#app-view');
        var login = $('#login-view');
        var setup = $('#setup-view');
        if (app) app.classList.add('hidden');
        if (login) login.classList.add('hidden');
        if (setup) setup.classList.remove('hidden');
        var reserved = info && Array.isArray(info.adminsConfigured) ? info.adminsConfigured : [];
        var hint = $('#setup-reserved');
        if (hint) {
            if (reserved.length) {
                hint.textContent = '服务端已配置保留管理员用户名：' + reserved.join('、') + '（请用其中一个注册）';
                hint.classList.remove('hidden');
            } else {
                hint.textContent = '';
                hint.classList.add('hidden');
            }
        }
        setupError('');
        var username = $('#setup-username');
        if (username) {
            setTimeout(function () { try { username.focus(); } catch (err) { /* ignore */ } }, 0);
        }
    }

    async function handleSetup(event) {
        event.preventDefault();
        var username = $('#setup-username').value.trim();
        var nickname = $('#setup-nickname').value.trim();
        var password = $('#setup-password').value;
        var confirm = $('#setup-confirm').value;
        if (!username || !password) {
            setupError('请输入管理员用户名和密码');
            return;
        }
        if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
            setupError('用户名需为 3–20 位字母、数字或下划线');
            return;
        }
        if (password.length < 8) {
            setupError('密码至少 8 位');
            return;
        }
        if (password !== confirm) {
            setupError('两次输入的密码不一致');
            return;
        }
        var submit = $('#setup-submit');
        if (submit) submit.disabled = true;
        setupError('');
        try {
            var res = await fetch('/api/admin/setup', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: username, password: password, nickname: nickname || undefined })
            });
            var data = null;
            try { data = await res.json(); } catch (err) { data = null; }
            if (!res.ok || !data || data.ok === false) {
                var code = data && data.error ? data.error : ('HTTP ' + res.status);
                throw new Error(errText(code, data && data.message ? data.message : ''));
            }
            if (data.token) {
                state.token = data.token;
                state.user = data.user || null;
                try {
                    sessionStorage.setItem(TOKEN_KEY, state.token);
                    sessionStorage.setItem(USER_KEY, JSON.stringify(state.user || {}));
                } catch (err) { /* ignore */ }
                showApp();
                toast('管理员账号已创建', 'ok');
            } else {
                showLogin('');
                toast('管理员账号已创建，请登录', 'ok');
            }
        } catch (err) {
            setupError(err && err.message ? err.message : '初始化失败');
        } finally {
            if (submit) submit.disabled = false;
        }
    }

    async function boot() {
        try {
            var setupRes = await fetch('/api/admin/setup', { cache: 'no-store' });
            if (setupRes.ok) {
                var setupData = await setupRes.json();
                if (setupData && setupData.ok !== false && setupData.needed) {
                    showSetup(setupData);
                    return;
                }
            }
        } catch (err) { /* 老服务端或网络异常：按原流程走登录 */ }
        try {
            state.user = JSON.parse(sessionStorage.getItem(USER_KEY) || 'null');
        } catch (err) {
            state.user = null;
        }
        if (!state.token) {
            showLogin('');
            return;
        }
        try {
            await api('/api/admin/stats');
            showApp();
        } catch (err) {
            if (err && err.message === 'unauthorized') return;
            showLogin(err && err.message ? err.message : '无法连接服务器');
        }
    }

    // ---- overview ----

    async function loadStats(silent) {
        try {
            var data = await api('/api/admin/stats');
            var stats = data.stats || {};
            var cards = [
                ['在线用户', stats.onlineUsers],
                ['WebSocket 连接', stats.connections],
                ['活跃房间', stats.activeRooms],
                ['房间总数', stats.totalRooms],
                ['用户总数', stats.totalUsers],
                ['24h 聊天消息', stats.messages24h],
                ['24h 私信', stats.dm24h]
            ];
            var host = $('#stat-cards');
            if (host) {
                host.innerHTML = cards.map(function (item) {
                    return '<div class="stat-card"><div class="stat-label">' + esc(item[0]) + '</div>'
                        + '<div class="stat-value">' + esc(item[1] === undefined || item[1] === null ? 0 : item[1]) + '</div></div>';
                }).join('');
            }
            var meta = $('#stats-meta');
            if (meta) meta.textContent = '服务版本 v' + (data.version || '?') + ' · 服务器时间 ' + fmtTime(data.serverTime);
        } catch (err) {
            if (!silent) handleApiError(err);
        }
    }

    async function loadBackups() {
        try {
            var data = await api('/api/admin/backups');
            state.backups = Array.isArray(data.backups) ? data.backups : [];
            var host = $('#backup-list');
            if (!host) return;
            if (!state.backups.length) {
                host.innerHTML = '<p class="hint">暂无备份</p>';
                return;
            }
            host.innerHTML = state.backups.map(function (item) {
                return '<div class="list-row">'
                    + '<div><div class="strong">' + esc(item.name) + '</div>'
                    + '<div class="hint">' + esc(fmtSize(item.size)) + ' · ' + esc(fmtTime(item.createdAt)) + '</div></div>'
                    + '<button class="btn small" type="button" data-backup-download="' + esc(item.name) + '">下载</button>'
                    + '</div>';
            }).join('');
        } catch (err) {
            handleApiError(err);
        }
    }

    async function handleBackupListClick(event) {
        var btn = event.target.closest('button[data-backup-download]');
        if (!btn) return;
        var name = btn.getAttribute('data-backup-download');
        try {
            await downloadFile('/api/admin/backups/' + encodeURIComponent(name), name);
            toast('备份下载已开始', 'ok');
        } catch (err) {
            handleApiError(err);
        }
    }

    async function createBackup() {
        var btn = $('#backup-create');
        if (btn) btn.disabled = true;
        try {
            var data = await api('/api/admin/backup', { method: 'POST' });
            toast('已创建备份 ' + (data && data.name ? data.name : ''), 'ok');
            await loadBackups();
        } catch (err) {
            handleApiError(err);
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    async function handleExportClick() {
        var typeEl = $('#export-type');
        var formatEl = $('#export-format');
        var type = typeEl ? typeEl.value : 'users';
        var format = formatEl ? formatEl.value : 'json';
        var path = '/api/admin/export?type=' + encodeURIComponent(type) + '&format=' + encodeURIComponent(format);
        try {
            await downloadFile(path, 'canopy-export-' + type + '.' + format);
            toast('导出已开始下载', 'ok');
        } catch (err) {
            handleApiError(err);
        }
    }

    // ---- users ----

    async function loadUsers() {
        try {
            var params = new URLSearchParams();
            params.set('page', String(state.users.page));
            params.set('limit', String(state.users.limit));
            if (state.users.query) params.set('query', state.users.query);
            var data = await api('/api/admin/users?' + params.toString());
            state.usersList = Array.isArray(data.users) ? data.users : [];
            state.users.total = Number(data.total || 0);
            renderUsers();
        } catch (err) {
            handleApiError(err);
        }
    }

    function renderUsers() {
        var body = $('#users-body');
        if (!body) return;
        if (!state.usersList.length) {
            body.innerHTML = '<tr><td colspan="6" class="empty">没有匹配的用户</td></tr>';
        } else {
            body.innerHTML = state.usersList.map(function (user) {
                var id = String(user.id);
                var status = [];
                if (user.online) status.push('<span class="badge ok">在线</span>');
                else status.push('<span class="badge muted">离线</span>');
                if (user.banned || user.bannedAt) status.push('<span class="badge danger">已封禁</span>');
                if (user.isAdmin) status.push('<span class="badge accent">管理员</span>');
                var actions = '<button class="btn small ghost" type="button" data-action="detail" data-id="' + esc(id) + '">详情</button>';
                if (user.banned || user.bannedAt) {
                    actions += '<button class="btn small" type="button" data-action="unban" data-id="' + esc(id) + '">解封</button>';
                } else {
                    actions += '<button class="btn small danger" type="button" data-action="ban" data-id="' + esc(id) + '">封禁</button>';
                }
                actions += '<button class="btn small ghost" type="button" data-action="force-logout" data-id="' + esc(id) + '">强退</button>';
                actions += '<button class="btn small ghost" type="button" data-action="reset-password" data-id="' + esc(id) + '">重置密码</button>';
                actions += user.isAdmin
                    ? '<button class="btn small ghost" type="button" data-action="set-admin" data-admin="0" data-id="' + esc(id) + '">撤管理员</button>'
                    : '<button class="btn small ghost" type="button" data-action="set-admin" data-admin="1" data-id="' + esc(id) + '">设管理员</button>';
                actions += '<button class="btn small danger ghost" type="button" data-action="delete" data-id="' + esc(id) + '">删除</button>';
                return '<tr>'
                    + '<td><div class="strong">' + esc(user.username) + '</div><div class="hint">' + esc(user.nickname || '') + '</div></td>'
                    + '<td class="mono">' + esc(id) + '</td>'
                    + '<td>' + status.join(' ') + '</td>'
                    + '<td>' + esc(fmtTime(user.createdAt)) + '</td>'
                    + '<td>' + (user.bannedAt ? esc(fmtTime(user.bannedAt)) : '-') + '</td>'
                    + '<td class="actions">' + actions + '</td>'
                    + '</tr>';
            }).join('');
        }
        var totalPages = Math.max(1, Math.ceil(state.users.total / state.users.limit));
        var info = $('#users-page-info');
        if (info) info.textContent = '第 ' + state.users.page + ' / ' + totalPages + ' 页，共 ' + state.users.total + ' 人';
        var prev = $('#users-prev');
        var next = $('#users-next');
        if (prev) prev.disabled = state.users.page <= 1;
        if (next) next.disabled = state.users.page >= totalPages;
    }

    async function loadUserDetail(id) {
        try {
            var data = await api('/api/admin/users/' + encodeURIComponent(id));
            var user = data.user || {};
            var html = '<div class="detail-grid">'
                + detailRow('用户 ID', user.id)
                + detailRow('用户名', user.username)
                + detailRow('昵称', user.nickname || '')
                + detailRow('管理员', user.isAdmin ? '是' : '否')
                + detailRow('状态', (user.banned || user.bannedAt) ? '已封禁' : '正常')
                + detailRow('注册时间', fmtTime(user.createdAt))
                + detailRow('封禁时间', user.bannedAt ? fmtTime(user.bannedAt) : '-')
                + detailRow('好友数', data.friendsCount)
                + detailRow('加入房间数', data.roomsCount)
                + detailRow('历史记录数', data.historyCount)
                + '</div>';
            openModal('用户详情', html);
        } catch (err) {
            handleApiError(err);
        }
    }

    async function handleUserAction(event) {
        var btn = event.target.closest('button[data-action]');
        if (!btn) return;
        var action = btn.getAttribute('data-action');
        var id = btn.getAttribute('data-id');
        if (!action || !id) return;
        var user = null;
        for (var i = 0; i < state.usersList.length; i += 1) {
            if (String(state.usersList[i].id) === String(id)) user = state.usersList[i];
        }
        if (!user) user = { id: id, username: id };
        var base = '/api/admin/users/' + encodeURIComponent(id);
        try {
            if (action === 'detail') {
                await loadUserDetail(id);
                return;
            }
            if (action === 'ban') {
                var reason = window.prompt('封禁原因（可选）', '');
                if (reason === null) return;
                await api(base + '/ban', { method: 'POST', body: { reason: reason } });
                toast('用户 ' + user.username + ' 已封禁', 'ok');
                await loadUsers();
                return;
            }
            if (action === 'unban') {
                if (!confirmAction('确定解除用户 ' + user.username + ' 的封禁吗？')) return;
                await api(base + '/unban', { method: 'POST' });
                toast('已解除封禁', 'ok');
                await loadUsers();
                return;
            }
            if (action === 'force-logout') {
                if (!confirmAction('确定强制用户 ' + user.username + ' 退出登录吗？')) return;
                await api(base + '/force-logout', { method: 'POST', body: { reason: 'admin' } });
                toast('已强制退出', 'ok');
                await loadUsers();
                return;
            }
            if (action === 'reset-password') {
                if (!confirmAction('确定重置用户 ' + user.username + ' 的密码吗？该用户的所有会话将被注销。')) return;
                var resetData = await api(base + '/reset-password', { method: 'POST' });
                openModal('临时密码',
                    '<p>请立即将以下临时密码交给用户；关闭后无法再次查看：</p>'
                    + '<pre class="secret">' + esc(resetData.password) + '</pre>'
                    + '<div class="row"><button class="btn" type="button" id="copy-temp-password">复制密码</button></div>');
                var copyBtn = $('#copy-temp-password');
                if (copyBtn) copyBtn.addEventListener('click', function () { copyText(resetData.password); });
                return;
            }
            if (action === 'set-admin') {
                var makeAdmin = btn.getAttribute('data-admin') === '1';
                var question = makeAdmin
                    ? '确定将 ' + user.username + ' 设为管理员吗？'
                    : '确定撤销 ' + user.username + ' 的管理员身份吗？';
                if (!confirmAction(question)) return;
                await api(base + '/admin', { method: 'POST', body: { isAdmin: makeAdmin } });
                toast(makeAdmin ? '已设为管理员' : '已撤销管理员', 'ok');
                await loadUsers();
                return;
            }
            if (action === 'delete') {
                if (!confirmAction('确定永久删除用户 ' + user.username + ' 吗？其房间、消息和个人数据将被清理，此操作不可恢复。')) return;
                await api(base, { method: 'DELETE' });
                toast('用户已删除', 'ok');
                await loadUsers();
            }
        } catch (err) {
            handleApiError(err);
        }
    }

    // ---- rooms ----

    async function loadRooms() {
        try {
            var params = new URLSearchParams();
            var statusEl = $('#rooms-status');
            var queryEl = $('#rooms-query');
            params.set('status', statusEl ? statusEl.value : 'all');
            var query = queryEl ? queryEl.value.trim() : '';
            if (query) params.set('query', query);
            var data = await api('/api/admin/rooms?' + params.toString());
            state.roomsList = Array.isArray(data.rooms) ? data.rooms : [];
            renderRooms();
        } catch (err) {
            handleApiError(err);
        }
    }

    function renderRooms() {
        var body = $('#rooms-body');
        if (!body) return;
        if (!state.roomsList.length) {
            body.innerHTML = '<tr><td colspan="6" class="empty">没有匹配的房间</td></tr>';
            return;
        }
        body.innerHTML = state.roomsList.map(function (room) {
            var id = String(room.id);
            var hostName = room.host && (room.host.nickname || room.host.username)
                ? (room.host.nickname || room.host.username)
                : (room.hostId || '-');
            var status = room.closedAt
                ? '<span class="badge muted">已关闭</span>'
                : '<span class="badge ok">活跃</span>';
            return '<tr>'
                + '<td><div class="strong">' + esc(room.title || '(无标题)') + '</div>'
                + '<div class="hint mono">' + esc(room.code || '') + ' · ' + esc(id) + '</div></td>'
                + '<td>' + esc(hostName) + '</td>'
                + '<td>' + esc(room.memberCount === undefined ? 0 : room.memberCount) + ' / ' + esc(room.maxMembers === undefined ? '-' : room.maxMembers) + '</td>'
                + '<td>' + status + '</td>'
                + '<td>' + esc(fmtTime(room.createdAt)) + '</td>'
                + '<td class="actions"><button class="btn small" type="button" data-room-id="' + esc(id) + '">详情 / 管理</button></td>'
                + '</tr>';
        }).join('');
    }

    async function loadRoomDetail(id) {
        try {
            var data = await api('/api/admin/rooms/' + encodeURIComponent(id));
            state.roomDetail = data;
            openModal('房间详情', renderRoomDetail(data));
        } catch (err) {
            handleApiError(err);
        }
    }

    function renderRoomDetail(data) {
        var room = data.room || {};
        var members = Array.isArray(data.members) ? data.members : [];
        var queue = Array.isArray(data.queue) ? data.queue : [];
        var favorites = Array.isArray(data.favorites) ? data.favorites : [];
        var messages = Array.isArray(data.messages) ? data.messages : [];
        var playback = data.playback;
        var html = '<div class="detail-grid">'
            + detailRow('房间 ID', room.id)
            + detailRow('标题', room.title)
            + detailRow('房间码', room.code)
            + detailRow('房主', (room.host && (room.host.nickname || room.host.username)) || room.hostId || '-')
            + detailRow('状态', room.closedAt ? ('已关闭' + (room.closeReason ? '（' + room.closeReason + '）' : '')) : '活跃')
            + detailRow('人数', String(room.memberCount === undefined ? members.length : room.memberCount) + ' / ' + String(room.maxMembers === undefined ? '-' : room.maxMembers))
            + detailRow('公开房间', room.isPublic ? '是' : '否')
            + detailRow('允许成员播放控制', room.allowMemberPlayback ? '是' : '否')
            + detailRow('允许成员编辑队列', room.allowMemberQueue ? '是' : '否')
            + detailRow('创建时间', fmtTime(room.createdAt))
            + detailRow('公告', room.announcement || '')
            + detailRow('描述', room.description || '')
            + '</div>';
        if (!room.closedAt) {
            html += '<div class="action-bar">'
                + '<label class="inline-field">人数上限 '
                + '<input class="input small-input" id="room-max-input" type="number" min="2" max="50" value="' + esc(room.maxMembers || 8) + '" /> '
                + '<button class="btn small" type="button" data-room-action="set-max">保存</button></label>'
                + '<button class="btn small danger" type="button" data-room-action="close">强制关闭房间</button>'
                + '<button class="btn small ghost" type="button" data-room-action="clear-chat">清空聊天</button>'
                + '</div>';
        } else {
            html += '<div class="action-bar"><button class="btn small ghost" type="button" data-room-action="clear-chat">清空聊天</button></div>';
        }
        html += '<h4>成员（' + members.length + '）</h4>';
        if (!members.length) {
            html += '<p class="hint">暂无成员</p>';
        } else {
            html += '<div class="table-wrap"><table class="table"><thead><tr><th>用户</th><th>ID</th><th>状态</th><th>操作</th></tr></thead><tbody>'
                + members.map(function (member) {
                    var uid = String(member.id);
                    var flags = [];
                    if (member.isHost) flags.push('<span class="badge accent">房主</span>');
                    flags.push(member.online ? '<span class="badge ok">在线</span>' : '<span class="badge muted">离线</span>');
                    if (member.muted) flags.push('<span class="badge warn">已禁言</span>');
                    var acts = '';
                    if (!member.isHost) {
                        acts = '<button class="btn small ghost" type="button" data-room-action="kick" data-user-id="' + esc(uid) + '">踢出</button>'
                            + '<button class="btn small danger ghost" type="button" data-room-action="ban" data-user-id="' + esc(uid) + '">踢出并拉黑</button>';
                    }
                    return '<tr><td><div class="strong">' + esc(member.nickname || member.username || '') + '</div>'
                        + '<div class="hint">' + esc(member.username || '') + '</div></td>'
                        + '<td class="mono">' + esc(uid) + '</td><td>' + flags.join(' ') + '</td>'
                        + '<td class="actions">' + acts + '</td></tr>';
                }).join('')
                + '</tbody></table></div>';
        }
        html += '<h4>播放状态</h4><pre class="json">' + esc(playback ? JSON.stringify(playback, null, 2) : '暂无播放状态') + '</pre>';
        html += '<h4>队列（' + queue.length + '）</h4>';
        if (!queue.length) {
            html += '<p class="hint">队列为空</p>';
        } else {
            html += '<div class="table-wrap"><table class="table"><thead><tr><th>#</th><th>歌曲</th><th>添加者</th></tr></thead><tbody>'
                + queue.map(function (item, index) {
                    var song = item.song || {};
                    var addedBy = item.addedBy && item.addedBy.nickname ? item.addedBy.nickname : '';
                    return '<tr><td>' + (index + 1) + '</td>'
                        + '<td><div class="strong">' + esc(song.title || '(未知歌曲)') + '</div>'
                        + '<div class="hint">' + esc(song.artist || '') + '</div></td>'
                        + '<td>' + esc(addedBy) + '</td></tr>';
                }).join('')
                + '</tbody></table></div>';
        }
        html += '<h4>收藏（' + favorites.length + '）</h4>';
        if (!favorites.length) {
            html += '<p class="hint">暂无收藏</p>';
        } else {
            html += '<div class="table-wrap"><table class="table"><thead><tr><th>歌曲</th><th>添加者</th></tr></thead><tbody>'
                + favorites.map(function (item) {
                    var song = item.song || {};
                    var addedBy = item.addedBy && item.addedBy.nickname ? item.addedBy.nickname : '';
                    return '<tr><td><div class="strong">' + esc(song.title || item.songKey || '') + '</div>'
                        + '<div class="hint">' + esc(song.artist || '') + '</div></td>'
                        + '<td>' + esc(addedBy) + '</td></tr>';
                }).join('')
                + '</tbody></table></div>';
        }
        html += '<h4>最近聊天（' + messages.length + '）</h4>';
        if (!messages.length) {
            html += '<p class="hint">暂无聊天消息</p>';
        } else {
            html += messages.map(function (message) {
                return '<div class="msg-line"><span class="hint">' + esc(fmtTime(message.createdAt)) + '</span> '
                    + '<span class="strong">' + esc(message.nickname || message.userId || '系统') + '</span>：'
                    + esc(message.text || '') + '</div>';
            }).join('');
        }
        return html;
    }

    async function handleRoomDetailAction(event) {
        var btn = event.target.closest('button[data-room-action]');
        if (!btn) return;
        var action = btn.getAttribute('data-room-action');
        if (!state.roomDetail || !state.roomDetail.room) return;
        var room = state.roomDetail.room;
        var roomId = room.id;
        var base = '/api/admin/rooms/' + encodeURIComponent(roomId);
        try {
            if (action === 'close') {
                var reason = window.prompt('关闭原因（可选）', 'admin');
                if (reason === null) return;
                await api(base + '/close', { method: 'POST', body: { reason: reason } });
                toast('房间已关闭', 'ok');
                closeModal();
                await loadRooms();
                return;
            }
            if (action === 'clear-chat') {
                if (!confirmAction('确定清空该房间的聊天记录吗？')) return;
                await api(base + '/clear-chat', { method: 'POST' });
                toast('聊天已清空', 'ok');
            } else if (action === 'set-max') {
                var input = $('#room-max-input');
                var maxMembers = input ? Number(input.value) : NaN;
                if (!isFinite(maxMembers) || Math.floor(maxMembers) !== maxMembers || maxMembers < 2 || maxMembers > 50) {
                    toast('人数上限需为 2 到 50 的整数', 'err');
                    return;
                }
                await api(base, { method: 'PATCH', body: { maxMembers: maxMembers } });
                toast('人数上限已更新', 'ok');
            } else if (action === 'kick' || action === 'ban') {
                var userId = btn.getAttribute('data-user-id');
                if (!userId) return;
                var question = action === 'ban' ? '确定将该成员踢出并拉黑吗？' : '确定将该成员踢出房间吗？';
                if (!confirmAction(question)) return;
                await api(base + '/kick', { method: 'POST', body: { userId: userId, ban: action === 'ban' } });
                toast('操作成功', 'ok');
            } else {
                return;
            }
            await loadRoomDetail(roomId);
            await loadRooms();
        } catch (err) {
            handleApiError(err);
        }
    }

    // ---- content ----

    async function loadContent() {
        await Promise.all([loadMessages(), loadAvatars(), loadAnnouncements(), loadIps(), loadSensitiveWords()]);
    }

    async function loadMessages() {
        try {
            var params = new URLSearchParams();
            var typeEl = $('#msg-type');
            var queryEl = $('#msg-query');
            var roomEl = $('#msg-room');
            var userEl = $('#msg-user');
            params.set('type', typeEl ? typeEl.value : 'all');
            var query = queryEl ? queryEl.value.trim() : '';
            if (query) params.set('query', query);
            var roomId = roomEl ? roomEl.value.trim() : '';
            if (roomId) params.set('roomId', roomId);
            var userId = userEl ? userEl.value.trim() : '';
            if (userId) params.set('userId', userId);
            var data = await api('/api/admin/messages?' + params.toString());
            var list = Array.isArray(data.messages) ? data.messages : [];
            var body = $('#messages-body');
            if (!body) return;
            if (!list.length) {
                body.innerHTML = '<tr><td colspan="6" class="empty">没有匹配的消息</td></tr>';
                return;
            }
            body.innerHTML = list.map(function (msg) {
                var isChat = msg.type === 'chat';
                var who = isChat
                    ? ((msg.nickname || msg.username || '') + (msg.username ? ' (@' + msg.username + ')' : ''))
                    : ((msg.senderNickname || msg.senderUsername || '') + ' → ' + (msg.recipientNickname || msg.recipientUsername || ''));
                var where = isChat ? ((msg.roomTitle || '房间') + ' [' + (msg.roomId || '') + ']') : '私信';
                return '<tr>'
                    + '<td><span class="badge ' + (isChat ? 'accent' : 'warn') + '">' + (isChat ? '聊天' : '私信') + '</span></td>'
                    + '<td>' + esc(who) + '</td>'
                    + '<td>' + esc(where) + '</td>'
                    + '<td class="msg-text">' + esc(msg.text || '') + '</td>'
                    + '<td>' + esc(fmtTime(msg.createdAt)) + '</td>'
                    + '<td class="actions"><button class="btn small danger ghost" type="button" data-message-id="' + esc(msg.id) + '" data-message-type="' + esc(msg.type) + '">删除</button></td>'
                    + '</tr>';
            }).join('');
        } catch (err) {
            handleApiError(err);
        }
    }

    async function handleMessageDelete(event) {
        var btn = event.target.closest('button[data-message-id]');
        if (!btn) return;
        var id = btn.getAttribute('data-message-id');
        var type = btn.getAttribute('data-message-type');
        if (!id || !type) return;
        if (!confirmAction('确定删除这条' + (type === 'dm' ? '私信' : '聊天') + '消息吗？')) return;
        try {
            await api('/api/admin/messages/' + encodeURIComponent(id) + '?type=' + encodeURIComponent(type), { method: 'DELETE' });
            toast('消息已删除', 'ok');
            await loadMessages();
        } catch (err) {
            handleApiError(err);
        }
    }

    async function loadAvatars() {
        try {
            var data = await api('/api/admin/avatars');
            var list = Array.isArray(data.avatars) ? data.avatars : [];
            var host = $('#avatars-list');
            if (!host) return;
            if (!list.length) {
                host.innerHTML = '<p class="hint">暂无用户头像</p>';
                return;
            }
            host.innerHTML = list.map(function (item) {
                var uid = String(item.userId || item.id || '');
                var avatar = item.avatar || '';
                if (avatar.indexOf('/') !== 0 && avatar.indexOf('data:') !== 0) {
                    avatar = '/api/avatars/' + encodeURIComponent(uid);
                }
                return '<div class="avatar-card">'
                    + '<img class="avatar-img" src="' + esc(avatar) + '" alt="avatar" />'
                    + '<div class="avatar-meta"><div class="strong">' + esc(item.nickname || item.username || uid) + '</div>'
                    + '<div class="hint mono">' + esc(uid) + '</div></div>'
                    + '<button class="btn small danger ghost" type="button" data-avatar-user="' + esc(uid) + '">删除</button>'
                    + '</div>';
            }).join('');
            $$('.avatar-img', host).forEach(function (img) {
                img.addEventListener('error', function () { img.style.visibility = 'hidden'; });
            });
        } catch (err) {
            handleApiError(err);
        }
    }

    async function handleAvatarDelete(event) {
        var btn = event.target.closest('button[data-avatar-user]');
        if (!btn) return;
        var userId = btn.getAttribute('data-avatar-user');
        if (!userId) return;
        if (!confirmAction('确定删除该用户的头像吗？')) return;
        try {
            await api('/api/admin/avatars/' + encodeURIComponent(userId), { method: 'DELETE' });
            toast('头像已删除', 'ok');
            await loadAvatars();
        } catch (err) {
            handleApiError(err);
        }
    }

    async function loadAnnouncements() {
        try {
            var data = await api('/api/admin/announcements');
            var list = Array.isArray(data.announcements) ? data.announcements : [];
            var host = $('#announcements-list');
            if (!host) return;
            if (!list.length) {
                host.innerHTML = '<p class="hint">当前没有生效的公告</p>';
                return;
            }
            host.innerHTML = list.map(function (item) {
                var expiry = item.expiresAt ? ' · 到期 ' + fmtTime(item.expiresAt) : '';
                return '<div class="announcement-item"><div class="strong">' + esc(item.text) + '</div>'
                    + '<div class="hint">发布于 ' + esc(fmtTime(item.createdAt)) + esc(expiry) + '</div></div>';
            }).join('');
        } catch (err) {
            handleApiError(err);
        }
    }

    async function createAnnouncement() {
        var textEl = $('#announcement-text');
        var expiresEl = $('#announcement-expires');
        var text = textEl ? textEl.value.trim() : '';
        if (!text) {
            toast('请输入公告内容', 'err');
            return;
        }
        if (text.length > 500) {
            toast('公告不能超过 500 个字符', 'err');
            return;
        }
        var body = { text: text };
        if (expiresEl && expiresEl.value) {
            var ts = new Date(expiresEl.value).getTime();
            if (!isFinite(ts)) {
                toast('到期时间格式无效', 'err');
                return;
            }
            body.expiresAt = ts;
        }
        try {
            await api('/api/admin/announcement', { method: 'POST', body: body });
            if (textEl) textEl.value = '';
            if (expiresEl) expiresEl.value = '';
            toast('公告已发布并推送', 'ok');
            await loadAnnouncements();
        } catch (err) {
            handleApiError(err);
        }
    }

    async function disableAnnouncement() {
        if (!confirmAction('确定关闭当前生效的系统公告吗？')) return;
        try {
            await api('/api/admin/announcement/disable', { method: 'POST' });
            toast('公告已关闭', 'ok');
            await loadAnnouncements();
        } catch (err) {
            handleApiError(err);
        }
    }

    async function fetchConfig() {
        var data = await api('/api/admin/config');
        state.config = data.config || data;
        return state.config;
    }

    async function loadSensitiveWords() {
        try {
            var cfg = await fetchConfig();
            state.sensitiveWords = Array.isArray(cfg.sensitiveWords)
                ? cfg.sensitiveWords.map(function (item) { return { word: item.word, action: item.action }; })
                : [];
            renderSensitiveWords();
        } catch (err) {
            handleApiError(err);
        }
    }

    function renderSensitiveWords() {
        var host = $('#sensitive-list');
        if (!host) return;
        if (!state.sensitiveWords.length) {
            host.innerHTML = '<p class="hint">暂无敏感词，点击“添加一行”新增</p>';
            return;
        }
        host.innerHTML = state.sensitiveWords.map(function (item, index) {
            return '<div class="sensitive-row">'
                + '<input class="input" data-sensitive-word="' + index + '" maxlength="100" value="' + esc(item.word) + '" placeholder="敏感词" />'
                + '<select class="input" data-sensitive-action="' + index + '">'
                + '<option value="block"' + (item.action === 'block' ? ' selected' : '') + '>拦截（block）</option>'
                + '<option value="mask"' + (item.action === 'mask' ? ' selected' : '') + '>打码（mask）</option>'
                + '</select>'
                + '<button class="btn small danger ghost" type="button" data-sensitive-remove="' + index + '">删除</button>'
                + '</div>';
        }).join('');
    }

    function handleSensitiveInput(event) {
        var input = event.target.closest('input[data-sensitive-word]');
        if (!input) return;
        var index = Number(input.getAttribute('data-sensitive-word'));
        if (state.sensitiveWords[index]) state.sensitiveWords[index].word = input.value;
    }

    function handleSensitiveChange(event) {
        var select = event.target.closest('select[data-sensitive-action]');
        if (!select) return;
        var index = Number(select.getAttribute('data-sensitive-action'));
        if (state.sensitiveWords[index]) state.sensitiveWords[index].action = select.value;
    }

    function handleSensitiveClick(event) {
        var btn = event.target.closest('button[data-sensitive-remove]');
        if (!btn) return;
        var index = Number(btn.getAttribute('data-sensitive-remove'));
        if (!isNaN(index)) {
            state.sensitiveWords.splice(index, 1);
            renderSensitiveWords();
        }
    }

    async function saveSensitiveWords() {
        var cleaned = [];
        for (var i = 0; i < state.sensitiveWords.length; i += 1) {
            var item = state.sensitiveWords[i];
            var word = String(item.word || '').trim();
            if (!word) {
                toast('敏感词不能为空，请删除空行后再保存', 'err');
                return;
            }
            if (word.length > 100) {
                toast('敏感词长度不能超过 100 个字符', 'err');
                return;
            }
            cleaned.push({ word: word, action: item.action === 'mask' ? 'mask' : 'block' });
        }
        try {
            var data = await api('/api/admin/config', { method: 'PATCH', body: { sensitiveWords: cleaned } });
            state.config = data.config || data;
            state.sensitiveWords = Array.isArray(state.config.sensitiveWords)
                ? state.config.sensitiveWords.map(function (entry) { return { word: entry.word, action: entry.action }; })
                : [];
            renderSensitiveWords();
            toast('敏感词已保存', 'ok');
        } catch (err) {
            handleApiError(err);
        }
    }

    async function loadIps() {
        try {
            var data = await api('/api/admin/ips');
            var list = Array.isArray(data.ips) ? data.ips : [];
            var host = $('#ips-list');
            if (!host) return;
            if (!list.length) {
                host.innerHTML = '<p class="hint" style="margin-top:10px">暂无 IP 封禁记录</p>';
                return;
            }
            host.innerHTML = '<div class="table-wrap"><table class="table"><thead><tr><th>IP / CIDR</th><th>原因</th><th>创建时间</th><th>到期时间</th><th>状态</th><th>操作</th></tr></thead><tbody>'
                + list.map(function (item) {
                    var activeBadge = item.active === false
                        ? '<span class="badge muted">已过期</span>'
                        : '<span class="badge danger">生效中</span>';
                    return '<tr><td class="mono">' + esc(item.cidr) + '</td>'
                        + '<td>' + esc(item.reason || '') + '</td>'
                        + '<td>' + esc(fmtTime(item.createdAt)) + '</td>'
                        + '<td>' + esc(item.expiresAt ? fmtTime(item.expiresAt) : '永久') + '</td>'
                        + '<td>' + activeBadge + '</td>'
                        + '<td class="actions"><button class="btn small danger ghost" type="button" data-ip-delete="' + esc(item.id) + '">解封</button></td></tr>';
                }).join('')
                + '</tbody></table></div>';
        } catch (err) {
            handleApiError(err);
        }
    }

    async function addIp() {
        var cidrEl = $('#ip-cidr');
        var reasonEl = $('#ip-reason');
        var expiresEl = $('#ip-expires');
        var cidr = cidrEl ? cidrEl.value.trim() : '';
        if (!cidr) {
            toast('请输入 IP 或 CIDR', 'err');
            return;
        }
        var body = { cidr: cidr, reason: reasonEl ? reasonEl.value.trim() : '' };
        if (expiresEl && expiresEl.value) {
            var ts = new Date(expiresEl.value).getTime();
            if (!isFinite(ts)) {
                toast('到期时间格式无效', 'err');
                return;
            }
            body.expiresAt = ts;
        }
        try {
            await api('/api/admin/ips', { method: 'POST', body: body });
            if (cidrEl) cidrEl.value = '';
            if (reasonEl) reasonEl.value = '';
            if (expiresEl) expiresEl.value = '';
            toast('已添加 IP 封禁', 'ok');
            await loadIps();
        } catch (err) {
            handleApiError(err);
        }
    }

    async function handleIpDelete(event) {
        var btn = event.target.closest('button[data-ip-delete]');
        if (!btn) return;
        var id = btn.getAttribute('data-ip-delete');
        if (!id) return;
        if (!confirmAction('确定解除该 IP 封禁吗？')) return;
        try {
            await api('/api/admin/ips/' + encodeURIComponent(id), { method: 'DELETE' });
            toast('已解除 IP 封禁', 'ok');
            await loadIps();
        } catch (err) {
            handleApiError(err);
        }
    }

    // ---- config ----

    var AGREEMENT_MAX = 10000;

    // The three client-facing policy documents, each editable as { zh, en } text.
    var POLICY_DOCS = [
        { key: 'userAgreement', prefix: 'agreement', label: '用户协议' },
        { key: 'privacyPolicy', prefix: 'privacy', label: '隐私政策' },
        { key: 'disclaimer', prefix: 'disclaimer', label: '免责声明' }
    ];

    function policyText(prefix, lang) {
        var el = $('#cfg-' + prefix + '-' + lang);
        return el ? el.value : '';
    }

    function updatePolicyCounters() {
        POLICY_DOCS.forEach(function (doc) {
            ['zh', 'en'].forEach(function (lang) {
                var counter = $('#cfg-' + doc.prefix + '-' + lang + '-count');
                if (counter) counter.textContent = policyText(doc.prefix, lang).length + ' / ' + AGREEMENT_MAX;
            });
        });
    }

    function renderPolicyUpdated(cfg) {
        POLICY_DOCS.forEach(function (doc) {
            var el = $('#' + doc.prefix + '-updated');
            if (!el) return;
            var ts = cfg ? Number(cfg[doc.key + 'UpdatedAt']) : NaN;
            if (!isFinite(ts) || ts <= 0) ts = cfg ? Number(cfg.configUpdatedAt) : NaN;
            el.textContent = isFinite(ts) && ts > 0 ? '服务器最近更新：' + fmtTime(ts) : '';
        });
    }

    async function loadConfig() {
        try {
            var cfg = await fetchConfig();
            var reg = $('#cfg-registrationOpen');
            if (reg) reg.checked = Boolean(cfg.registrationOpen);
            var max = $('#cfg-defaultMaxMembers');
            if (max) max.value = cfg.defaultMaxMembers === undefined ? 8 : cfg.defaultMaxMembers;
            var playback = $('#cfg-defaultAllowMemberPlayback');
            if (playback) playback.checked = Boolean(cfg.defaultAllowMemberPlayback);
            var queue = $('#cfg-defaultAllowMemberQueue');
            if (queue) queue.checked = Boolean(cfg.defaultAllowMemberQueue);
            var pub = $('#cfg-defaultIsPublic');
            if (pub) pub.checked = Boolean(cfg.defaultIsPublic);
            POLICY_DOCS.forEach(function (doc) {
                var docText = cfg[doc.key] && typeof cfg[doc.key] === 'object' ? cfg[doc.key] : {};
                ['zh', 'en'].forEach(function (lang) {
                    var el = $('#cfg-' + doc.prefix + '-' + lang);
                    if (el) el.value = typeof docText[lang] === 'string' ? docText[lang] : '';
                });
            });
            updatePolicyCounters();
            renderPolicyUpdated(cfg);
            var extras = [];
            extras.push('管理员账号：' + ((cfg.admins && cfg.admins.length) ? cfg.admins.join(', ') : '未配置 CANOPY_ADMINS'));
            extras.push('管理员 IP 白名单：' + ((cfg.adminIps && cfg.adminIps.length) ? cfg.adminIps.join(', ') : '未限制'));
            if (cfg.publicUrl) extras.push('公开地址：' + cfg.publicUrl);
            var extraHost = $('#config-extra');
            if (extraHost) {
                extraHost.innerHTML = extras.map(function (line) { return '<div>' + esc(line) + '</div>'; }).join('');
            }
        } catch (err) {
            handleApiError(err);
        }
    }

    async function saveConfig() {
        var maxEl = $('#cfg-defaultMaxMembers');
        var maxMembers = maxEl ? Number(maxEl.value) : NaN;
        if (!isFinite(maxMembers) || Math.floor(maxMembers) !== maxMembers || maxMembers < 2 || maxMembers > 50) {
            toast('默认人数上限需为 2 到 50 的整数', 'err');
            return;
        }
        var patch = {
            registrationOpen: $('#cfg-registrationOpen').checked,
            defaultMaxMembers: maxMembers,
            defaultAllowMemberPlayback: $('#cfg-defaultAllowMemberPlayback').checked,
            defaultAllowMemberQueue: $('#cfg-defaultAllowMemberQueue').checked,
            defaultIsPublic: $('#cfg-defaultIsPublic').checked
        };
        try {
            var data = await api('/api/admin/config', { method: 'PATCH', body: patch });
            state.config = data.config || data;
            toast('配置已保存', 'ok');
            await loadConfig();
        } catch (err) {
            handleApiError(err);
        }
    }

    async function savePolicyDoc(doc) {
        var zh = policyText(doc.prefix, 'zh');
        var en = policyText(doc.prefix, 'en');
        if (zh.length > AGREEMENT_MAX) {
            toast('中文' + doc.label + '不能超过 ' + AGREEMENT_MAX + ' 个字符', 'err');
            return;
        }
        if (en.length > AGREEMENT_MAX) {
            toast('英文' + doc.label + '不能超过 ' + AGREEMENT_MAX + ' 个字符', 'err');
            return;
        }
        var btn = $('#' + doc.prefix + '-save');
        if (btn) btn.disabled = true;
        try {
            var patch = {};
            patch[doc.key] = { zh: zh, en: en };
            var data = await api('/api/admin/config', { method: 'PATCH', body: patch });
            state.config = data.config || data;
            renderPolicyUpdated(state.config);
            updatePolicyCounters();
            toast(doc.label + '已保存', 'ok');
        } catch (err) {
            handleApiError(err);
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    // ---- audit ----

    async function loadAudit() {
        try {
            var params = new URLSearchParams();
            params.set('limit', '200');
            var actionEl = $('#audit-action');
            var adminEl = $('#audit-admin');
            var action = actionEl ? actionEl.value.trim() : '';
            if (action) params.set('action', action);
            var adminId = adminEl ? adminEl.value.trim() : '';
            if (adminId) params.set('adminId', adminId);
            var data = await api('/api/admin/audit?' + params.toString());
            var list = Array.isArray(data.entries) ? data.entries : (Array.isArray(data.audit) ? data.audit : []);
            var body = $('#audit-body');
            if (!body) return;
            if (!list.length) {
                body.innerHTML = '<tr><td colspan="6" class="empty">暂无审计记录</td></tr>';
                return;
            }
            body.innerHTML = list.map(function (entry) {
                var detailText = '';
                try {
                    detailText = JSON.stringify(entry.detail === undefined ? {} : entry.detail);
                } catch (err) {
                    detailText = String(entry.detail);
                }
                var adminWho = entry.adminUsername ? (entry.adminUsername + ' (' + entry.adminId + ')') : (entry.adminId || '-');
                var target = (entry.targetType || '') + (entry.targetId ? ':' + entry.targetId : '');
                return '<tr>'
                    + '<td>' + esc(fmtTime(entry.createdAt)) + '</td>'
                    + '<td>' + esc(adminWho) + '</td>'
                    + '<td><span class="badge accent">' + esc(entry.action) + '</span></td>'
                    + '<td class="mono">' + esc(target) + '</td>'
                    + '<td class="detail-cell">' + esc(detailText) + '</td>'
                    + '<td class="mono">' + esc(entry.ip || '') + '</td>'
                    + '</tr>';
            }).join('');
        } catch (err) {
            handleApiError(err);
        }
    }

    // ---- logs ----

    async function loadLogs() {
        try {
            var limitEl = $('#logs-limit');
            var limit = limitEl ? limitEl.value : '100';
            var data = await api('/api/admin/logs?limit=' + encodeURIComponent(limit));
            var logs = Array.isArray(data.logs) ? data.logs : [];
            var out = $('#logs-output');
            if (!out) return;
            out.textContent = logs.length ? logs.join('\n') : '暂无日志';
            out.scrollTop = out.scrollHeight;
        } catch (err) {
            handleApiError(err);
        }
    }

    // ---- events ----

    function bindEvents() {
        var loginForm = $('#login-form');
        if (loginForm) loginForm.addEventListener('submit', handleLogin);
        var setupForm = $('#setup-form');
        if (setupForm) setupForm.addEventListener('submit', handleSetup);
        var logout = $('#logout-btn');
        if (logout) {
            logout.addEventListener('click', function () {
                handleLogout();
            });
        }
        var tabs = $('#tabs');
        if (tabs) {
            tabs.addEventListener('click', function (event) {
                var btn = event.target.closest('button[data-tab]');
                if (btn) switchTab(btn.getAttribute('data-tab'));
            });
        }
        var modalClose = $('#modal-close');
        if (modalClose) modalClose.addEventListener('click', closeModal);
        var modal = $('#modal');
        if (modal) {
            modal.addEventListener('click', function (event) {
                if (event.target === modal) closeModal();
            });
        }
        var modalBody = $('#modal-body');
        if (modalBody) modalBody.addEventListener('click', handleRoomDetailAction);

        var statsRefresh = $('#stats-refresh');
        if (statsRefresh) statsRefresh.addEventListener('click', function () { loadStats(); });
        var backupCreate = $('#backup-create');
        if (backupCreate) backupCreate.addEventListener('click', createBackup);
        var backupRefresh = $('#backup-refresh');
        if (backupRefresh) backupRefresh.addEventListener('click', function () { loadBackups(); });
        var backupList = $('#backup-list');
        if (backupList) backupList.addEventListener('click', handleBackupListClick);
        var exportBtn = $('#export-btn');
        if (exportBtn) exportBtn.addEventListener('click', handleExportClick);

        var usersSearch = $('#users-search');
        if (usersSearch) {
            usersSearch.addEventListener('submit', function (event) {
                event.preventDefault();
                var input = $('#users-query');
                state.users.query = input ? input.value.trim() : '';
                state.users.page = 1;
                loadUsers();
            });
        }
        var usersPrev = $('#users-prev');
        if (usersPrev) {
            usersPrev.addEventListener('click', function () {
                if (state.users.page > 1) {
                    state.users.page -= 1;
                    loadUsers();
                }
            });
        }
        var usersNext = $('#users-next');
        if (usersNext) {
            usersNext.addEventListener('click', function () {
                var totalPages = Math.max(1, Math.ceil(state.users.total / state.users.limit));
                if (state.users.page < totalPages) {
                    state.users.page += 1;
                    loadUsers();
                }
            });
        }
        var usersBody = $('#users-body');
        if (usersBody) usersBody.addEventListener('click', handleUserAction);

        var roomsSearch = $('#rooms-search');
        if (roomsSearch) {
            roomsSearch.addEventListener('submit', function (event) {
                event.preventDefault();
                loadRooms();
            });
        }
        var roomsStatus = $('#rooms-status');
        if (roomsStatus) roomsStatus.addEventListener('change', function () { loadRooms(); });
        var roomsBody = $('#rooms-body');
        if (roomsBody) {
            roomsBody.addEventListener('click', function (event) {
                var btn = event.target.closest('button[data-room-id]');
                if (btn) loadRoomDetail(btn.getAttribute('data-room-id'));
            });
        }

        var msgSearch = $('#msg-search');
        if (msgSearch) msgSearch.addEventListener('click', function () { loadMessages(); });
        var msgType = $('#msg-type');
        if (msgType) msgType.addEventListener('change', function () { loadMessages(); });
        var msgQuery = $('#msg-query');
        if (msgQuery) {
            msgQuery.addEventListener('keydown', function (event) {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    loadMessages();
                }
            });
        }
        var messagesBody = $('#messages-body');
        if (messagesBody) messagesBody.addEventListener('click', handleMessageDelete);

        var avatarsList = $('#avatars-list');
        if (avatarsList) avatarsList.addEventListener('click', handleAvatarDelete);

        var announcementCreate = $('#announcement-create');
        if (announcementCreate) announcementCreate.addEventListener('click', createAnnouncement);
        var announcementDisable = $('#announcement-disable');
        if (announcementDisable) announcementDisable.addEventListener('click', disableAnnouncement);

        var sensitiveAdd = $('#sensitive-add');
        if (sensitiveAdd) {
            sensitiveAdd.addEventListener('click', function () {
                state.sensitiveWords.push({ word: '', action: 'block' });
                renderSensitiveWords();
            });
        }
        var sensitiveSave = $('#sensitive-save');
        if (sensitiveSave) sensitiveSave.addEventListener('click', saveSensitiveWords);
        var sensitiveList = $('#sensitive-list');
        if (sensitiveList) {
            sensitiveList.addEventListener('input', handleSensitiveInput);
            sensitiveList.addEventListener('change', handleSensitiveChange);
            sensitiveList.addEventListener('click', handleSensitiveClick);
        }

        var ipAdd = $('#ip-add');
        if (ipAdd) ipAdd.addEventListener('click', addIp);
        var ipsList = $('#ips-list');
        if (ipsList) ipsList.addEventListener('click', handleIpDelete);

        var configSave = $('#config-save');
        if (configSave) configSave.addEventListener('click', saveConfig);

        POLICY_DOCS.forEach(function (doc) {
            var saveBtn = $('#' + doc.prefix + '-save');
            if (saveBtn) saveBtn.addEventListener('click', function () { savePolicyDoc(doc); });
            ['zh', 'en'].forEach(function (lang) {
                var input = $('#cfg-' + doc.prefix + '-' + lang);
                if (input) input.addEventListener('input', updatePolicyCounters);
            });
        });

        var auditRefresh = $('#audit-refresh');
        if (auditRefresh) auditRefresh.addEventListener('click', function () { loadAudit(); });
        var auditAction = $('#audit-action');
        if (auditAction) {
            auditAction.addEventListener('keydown', function (event) {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    loadAudit();
                }
            });
        }
        var auditAdmin = $('#audit-admin');
        if (auditAdmin) {
            auditAdmin.addEventListener('keydown', function (event) {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    loadAudit();
                }
            });
        }

        var logsRefresh = $('#logs-refresh');
        if (logsRefresh) logsRefresh.addEventListener('click', function () { loadLogs(); });
        var logsLimit = $('#logs-limit');
        if (logsLimit) logsLimit.addEventListener('change', function () { loadLogs(); });
    }

    function init() {
        $$('[data-server-url]').forEach(function (el) {
            if (!el.textContent.trim()) el.textContent = window.location.origin;
        });
        try {
            state.user = JSON.parse(sessionStorage.getItem(USER_KEY) || 'null');
        } catch (err) {
            state.user = null;
        }
        bindEvents();
        boot();
    }

    init();
})();
</script>
</body>
</html>`;
    return html.replace(/__PUBLIC_URL__/g, () => safePublicUrl);
}
