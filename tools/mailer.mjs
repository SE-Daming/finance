/* QQ 邮箱发信 —— 只用一个 SMTP 会话，不引第三方依赖
 *
 * 为什么不用 nodemailer：这个仓库没有 package.json、没有任何 node_modules，所有脚本都是
 * 「clone 下来 node 直接跑」。为了发一封信拉一棵依赖树，还要让 Action 每次 npm i 一遍，
 * 换来的是「CSRF 防护、附件、模板」这些这里用不到的东西。发一封纯文本 + HTML 的信，
 * SMTP 协议本身只有十几行。
 *
 * QQ 邮箱的坑：密码不是登录密码，是「设置 → 账户 → POP3/SMTP 服务」里生成的**授权码**
 * （16 位，通常长得像 abcdwxyzefghijkl）。用登录密码会一直 535 认证失败。
 *
 * 端口 465 是「一上来就 TLS」（implicit TLS），不是 587 的 STARTTLS。这里只做 465。
 */
import net from 'node:net';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';

const CRLF = '\r\n';
const CMD_TIMEOUT = 20000;

/* ---------- 头部编码 ----------
 * 主题和发件人名字里会有中文，SMTP 头只认 ASCII，中文必须按 RFC 2047 编成
 * =?UTF-8?B?<base64>?=。不编的话 QQ 邮箱收到的是乱码标题，甚至直接 554 拒收。 */
function encodeWord(s) {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  return '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
}

/* base64 正文每 72 字符折一行：单行超过 998 字节违反 RFC 5321，有些服务器会直接截断 */
function b64Lines(text) {
  const s = Buffer.from(text, 'utf8').toString('base64');
  const out = [];
  for (let i = 0; i < s.length; i += 72) out.push(s.slice(i, i + 72));
  return out.join(CRLF);
}

function buildMessage({ from, fromName, to, subject, text, html }) {
  const boundary = 'wb-' + Date.now().toString(36) + '-' + randomBytes(4).toString('hex');
  const domain = (from.split('@')[1] || 'localhost');
  const msgId = '<' + Date.now().toString(36) + '.' + randomBytes(6).toString('hex') + '@' + domain + '>';

  const head = [
    'Date: ' + new Date().toUTCString(),
    'From: ' + (fromName ? encodeWord(fromName) + ' <' + from + '>' : from),
    'To: ' + to.join(', '),
    'Subject: ' + encodeWord(subject),
    'Message-ID: ' + msgId,
    'MIME-Version: 1.0',
    /* multipart/alternative：邮件客户端优先渲染 HTML，纯文本留作退路
     * （有的手机客户端、或者开了「纯文本模式」的邮箱只认最后一段） */
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
  ].join(CRLF);

  const parts = [];
  if (text) {
    parts.push([
      '--' + boundary,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      b64Lines(text),
    ].join(CRLF));
  }
  if (html) {
    parts.push([
      '--' + boundary,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      b64Lines(html),
    ].join(CRLF));
  }

  /* 结尾的 --boundary-- 后面必须还有一个 CRLF，否则 DATA 的终止符会被算进正文 */
  return head + CRLF + CRLF + parts.join(CRLF + CRLF) + CRLF + '--' + boundary + '--';
}

/* ---------- SMTP 会话 ---------- */

/* 一行一行读应答：服务器可能回多行（250-xxx 后跟 250 yyy），读到「第 4 个字符是空格」才算结束。
 *
 * 收到的应答先排队、不直接配对：连上之后服务器会**主动**发 220 问候语，那时候还没人调用
 * read()。直接「有等待者就交付、没有就丢弃」会把问候语丢掉，后面每条应答都错位一格。 */
function makeReader(socket) {
  let buf = '';
  let cur = null;          // 正在拼的这一条应答（多行时堆着）
  const queue = [];        // 已经完整、还没被取走的应答
  let pending = null;      // 正在等的 read()

  function deliver(res) {
    if (pending) {
      const p = pending;
      pending = null;
      clearTimeout(p.timer);
      p.resolve(res);
    } else {
      queue.push(res);
    }
  }

  function pump() {
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (!cur) cur = { lines: [] };
      cur.lines.push(line);
      if (/^\d{3}( |$)/.test(line)) {
        const res = { code: parseInt(line.slice(0, 3), 10), text: cur.lines.join('\n') };
        cur = null;
        deliver(res);
      }
    }
  }

  socket.setEncoding('utf8');
  socket.on('data', (chunk) => { buf += chunk; pump(); });

  return {
    read() {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending = null;
          reject(new Error('等待服务器应答超时（' + CMD_TIMEOUT + 'ms）'));
        }, CMD_TIMEOUT);
        pending = { resolve, reject, timer };
      });
    },
  };
}

function connectSocket({ host, port, secure }) {
  return new Promise((resolve, reject) => {
    const opts = { host, port, servername: host };
    const socket = secure ? tls.connect(opts) : net.connect(opts);
    const onErr = (err) => { socket.destroy(); reject(err); };
    socket.once('error', onErr);
    socket.setTimeout(CMD_TIMEOUT, () => onErr(new Error('连接 ' + host + ':' + port + ' 超时')));
    const ready = () => {
      socket.removeListener('error', onErr);
      socket.setTimeout(0);
      /* 之后出现的错误走 socket 的 error 事件，别让没人监听的 'error' 把进程带崩 */
      socket.on('error', () => {});
      resolve(socket);
    };
    if (secure) socket.once('secureConnect', ready);
    else socket.once('connect', ready);
  });
}

async function once(socket, reader, cmd) {
  if (cmd != null) socket.write(cmd + CRLF);
  const res = await reader.read();
  return res;
}

function expect(res, codes, what) {
  if (!codes.includes(res.code)) {
    throw new Error(what + ' 失败：' + res.text.split('\n').slice(-1)[0]);
  }
  return res;
}

/* 点填充（dot-stuffing）：SMTP 用「单独一个点」当正文结束符，正文里以点开头的行必须写成两个点。
 *
 * 本模块的正文一律走 base64，base64 字母表里没有点，所以这里实际上一次也不会命中。
 * 留着是为了报文结构哪天改成 8bit / 裸文本时不至于踩上「正文被拦腰截断」——
 * 那种故障在客户端看来只是「信只写了一半」，极难联想到 SMTP 的句号约定。 */
export function stuffDots(s) {
  return s.replace(/\r\n\./g, CRLF + '..');
}

/* ---------- 对外接口 ---------- */

/* 收件人可以是字符串或数组，字符串里允许用逗号分隔多个地址。
 *
 * 必须真的拆开：RCPT TO:<a@x.com,b@y.com> 这种把两个地址塞进一对尖括号的写法，
 * 服务器只会当成一个畸形地址退掉——而失败又被包在 try 里，表现成「信没发出去，
 * 日志里只有一行认证错误」，很难联想到是逗号没拆。
 * 中文逗号、分号也认：在手机上填配置时全角标点是常态。 */
export function parseRecipients(v) {
  return (Array.isArray(v) ? v : [v])
    .flatMap((x) => String(x == null ? '' : x).split(/[,;，；]/))
    .map((x) => x.trim())
    .filter(Boolean);
}

/* opts: { host, port, secure, user, pass, from, fromName, to[], subject, text, html }
 * user/pass 留空则跳过 AUTH（本地假服务器测试用） */
export async function sendMail(opts) {
  const host = opts.host || 'smtp.qq.com';
  const port = opts.port || 465;
  const secure = opts.secure !== false;
  const from = opts.from || opts.user;
  const to = parseRecipients(opts.to);

  if (!from) throw new Error('缺少发件地址（QQ_SMTP_USER 或配置里的 notify.email.from）');
  if (!to.length || !to[0]) throw new Error('缺少收件地址（ALERT_TO 或配置里的 notify.email.to）');

  const socket = await connectSocket({ host, port, secure });
  const reader = makeReader(socket);

  try {
    expect(await once(socket, reader), [220], '连上 SMTP');
    expect(await once(socket, reader, 'EHLO finance-dashboard'), [250], 'EHLO');

    if (opts.user && opts.pass) {
      expect(await once(socket, reader, 'AUTH LOGIN'), [334], 'AUTH LOGIN');
      expect(await once(socket, reader, Buffer.from(opts.user, 'utf8').toString('base64')), [334], '提交账号');
      expect(await once(socket, reader, Buffer.from(opts.pass, 'utf8').toString('base64')), [235], '提交授权码');
    }

    expect(await once(socket, reader, 'MAIL FROM:<' + from + '>'), [250], 'MAIL FROM');
    for (const rcpt of to) {
      expect(await once(socket, reader, 'RCPT TO:<' + rcpt + '>'), [250, 251], 'RCPT TO ' + rcpt);
    }
    expect(await once(socket, reader, 'DATA'), [354], 'DATA');

    const message = buildMessage({ from, fromName: opts.fromName, to, subject: opts.subject, text: opts.text, html: opts.html });
    expect(await once(socket, reader, stuffDots(message) + CRLF + '.'), [250], '发送正文');

    await once(socket, reader, 'QUIT').catch(() => {});
  } finally {
    socket.destroy();
  }

  return { from, to, subject: opts.subject };
}

/* 给本地测试用：把收到的原始报文拼起来，方便断言 */
export const _internals = { buildMessage, b64Lines, encodeWord };
