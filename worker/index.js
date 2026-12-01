// BZD 数模社 — 权益发放系统 Cloudflare Worker
// AI 服务：AI天卡、扣子卡密、AI额度、MMA兑换码
// 卡密兑换：数模知识库（文库 / 智库）与赛中资料（基础 / 进阶 / 完整）卡密

const PENDING_PREFIX = 'pending:';

// 卡密兑换的五种卡；list 为 KV 中的列表键
const KB_CARDS = {
  wenku: { list: 'KB_WENKU_LIST', name: 'BZD 文库会员', entry: 'wenku', note: '首次登录起 400 天有效' },
  zhiku: { list: 'KB_ZHIKU_LIST', name: 'BZD 智库会员', entry: 'zhiku', note: '首次登录起 400 天有效' },
  sj:    { list: 'KB_SJ_LIST',    name: '赛中资料 · 基础版', entry: 'comp', note: '首次登录时绑定当前竞赛，竞赛结束失效' },
  sa:    { list: 'KB_SA_LIST',    name: '赛中资料 · 进阶版', entry: 'comp', note: '首次登录时绑定当前竞赛，竞赛结束失效' },
  sf:    { list: 'KB_SF_LIST',    name: '赛中资料 · 完整版', entry: 'comp', note: '首次登录时绑定当前竞赛，竞赛结束失效' },
};

// 资料领取（2026-12 起的统一表单）：用户选一种资料 → 发哪张卡 + 最多可选几项 AI 服务
//   文库 / 智库：只发会员卡密；赛中资料：发卡密 + AI 服务 1 / 2 / 4 项；点赞赠送：只发 1 项 AI 服务
const PRODUCTS = {
  wenku: { name: 'BZD 文库会员',      kbCard: 'wenku', ai: 0 },
  zhiku: { name: 'BZD 智库会员',      kbCard: 'zhiku', ai: 0 },
  sj:    { name: '赛中资料 · 基础版', kbCard: 'sj',    ai: 1 },
  sa:    { name: '赛中资料 · 进阶版', kbCard: 'sa',    ai: 2 },
  sf:    { name: '赛中资料 · 完整版', kbCard: 'sf',    ai: 4 },
  like:  { name: '点赞赠送',          kbCard: '',      ai: 1, aiRequired: true },
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      if (path === '/api/apply' && method === 'POST') {
        return await handleApply(request, env, corsHeaders);
      }
      if (path === '/api/review' && (method === 'GET' || method === 'POST')) {
        return await handleReview(request, env, corsHeaders);
      }
      if (path === '/api/pending' && method === 'GET') {
        return await handlePending(request, env, corsHeaders);
      }
      return new Response('Not Found', { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
  }
};

// ============================================================
// ① 处理用户申请
// ============================================================
async function handleApply(request, env, corsHeaders) {
  const formData = await request.formData();
  const userEmail = (formData.get('email') || '').trim();
  const orderNote = (formData.get('order_note') || '').trim();
  const imageFile = formData.get('screenshot');

  if (!userEmail || !imageFile) {
    return json({ error: '请填写邮箱并上传截图' }, 400, corsHeaders);
  }

  // 先校验所选资料与 AI 服务数量，不合规直接拒绝（不落库、不发邮件）
  const product = (formData.get('product') || '').trim();
  const pick = {
    tianka: formData.get('want_tianka') === '1',
    coze:   formData.get('want_coze') === '1',
    quota:  formData.get('want_quota') === '1',
    mma:    formData.get('want_mma') === '1',
  };
  const pickCount = Object.values(pick).filter(Boolean).length;
  let applyType, kbCard, productName = '';
  let wantTianka, wantCoze, wantQuota, wantMma;
  if (product) {
    const p = PRODUCTS[product];
    if (!p) {
      return json({ error: '请选择要领取的资料' }, 400, corsHeaders);
    }
    if (pickCount > p.ai) {
      return json({ error: p.ai ? `${p.name}最多选 ${p.ai} 项 AI 服务` : `${p.name}不含 AI 服务，请取消勾选` }, 400, corsHeaders);
    }
    if (p.aiRequired && pickCount < 1) {
      return json({ error: `${p.name}请选择 1 项 AI 服务` }, 400, corsHeaders);
    }
    productName = p.name;
    kbCard = p.kbCard;
    applyType = kbCard ? (pickCount ? 'combo' : 'card') : 'ai';
    ({ tianka: wantTianka, coze: wantCoze, quota: wantQuota, mma: wantMma } = pick);
  } else {
    // 旧版表单（AI 服务领取 / 卡密兑换 二选一），保留兼容
    applyType = formData.get('apply_type') === 'card' ? 'card' : 'ai';
    kbCard = applyType === 'card' ? (formData.get('kb_card') || '') : '';
    if (applyType === 'card' && !KB_CARDS[kbCard]) {
      return json({ error: '请选择要兑换的卡密类型' }, 400, corsHeaders);
    }
    wantTianka = applyType === 'ai' && pick.tianka;
    wantCoze   = applyType === 'ai' && pick.coze;
    wantQuota  = applyType === 'ai' && pick.quota;
    wantMma    = applyType === 'ai' && pick.mma;
  }

  const applyId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const imageBytes = await imageFile.arrayBuffer();
  const imageUint8 = new Uint8Array(imageBytes);
  let imageBinary = '';
  for (let i = 0; i < imageUint8.length; i++) {
    imageBinary += String.fromCharCode(imageUint8[i]);
  }
  const imageBase64 = btoa(imageBinary);
  const imageType = imageFile.type || 'image/png';

  const record = {
    applyId,
    userEmail,
    orderNote,
    imageBase64,
    imageType,
    applyType,
    product,
    productName,
    kbCard,
    wantTianka,
    wantCoze,
    wantQuota,
    wantMma,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };

  await env.BZD_KV.put(
    `${PENDING_PREFIX}${applyId}`,
    JSON.stringify(record),
    { expirationTtl: 60 * 60 * 72 }
  );

  const emailHtml = `
<div style="font-family:'Microsoft YaHei',sans-serif;max-width:600px;margin:0 auto;">
  <div style="background:#0a2d6e;color:white;padding:20px;border-radius:8px 8px 0 0;">
    <h2 style="margin:0">📋 BZD数模社 · 新的卡密申请</h2>
  </div>
  <div style="background:#f0f6ff;padding:20px;border:1px solid #c0d4ef;">
    <p><strong>申请ID：</strong>${applyId}</p>
    <p><strong>用户邮箱：</strong>${userEmail}</p>
    <p><strong>订单备注：</strong>${orderNote || '（未填写）'}</p>
    <p><strong>申请时间：</strong>${record.createdAt}</p>
    ${adminApplyDetail(record)}
    <p><strong>支付截图：</strong></p>
    <img src="data:${imageType};base64,${imageBase64}"
         style="max-width:100%;border:1px solid #ccc;border-radius:4px;" />
  </div>
  <div style="padding:20px;text-align:center;background:white;border:1px solid #c0d4ef;border-top:none;border-radius:0 0 8px 8px;">
    <p style="color:#666;font-size:13px;">请核实截图后点击按钮：</p>
    <a href="https://api.bzdshumo.com/api/review?id=${applyId}&action=approve&secret=${env.ADMIN_SECRET}"
       style="display:inline-block;background:#1a8a50;color:white;padding:12px 36px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;margin-right:16px;">
      ✅ 通过 · 发权益
    </a>
    <a href="https://api.bzdshumo.com/api/review?id=${applyId}&action=reject&secret=${env.ADMIN_SECRET}"
       style="display:inline-block;background:#c55a11;color:white;padding:12px 36px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;">
      ❌ 拒绝
    </a>
  </div>
</div>`;

  // 申请已存入 KV，管理员通知邮件失败不应让用户以为提交失败
  try {
    await sendEmail(env, {
      to: env.ADMIN_EMAIL,
      subject: productName
        ? `【BZD资料领取·${productName}】${userEmail} · ${new Date().toLocaleString('zh-CN')}`
        : applyType === 'card'
          ? `【BZD卡密兑换·${KB_CARDS[kbCard].name}】${userEmail} · ${new Date().toLocaleString('zh-CN')}`
          : `【BZD AI服务申请】${userEmail} · ${new Date().toLocaleString('zh-CN')}`,
      html: emailHtml,
    });
  } catch (e) {
    console.log(`管理员通知邮件失败（申请已保存 ${applyId}）: ${e.message}`);
    return json({
      success: true,
      message: '申请已提交。通知邮件发送受限，如超过 2 小时未收到权益，请加微信 bzdsxjm521 并提供邮箱',
    }, 200, corsHeaders);
  }

  return json({ success: true, message: '申请已提交，请等待审核' }, 200, corsHeaders);
}

// 管理员通知邮件里的「申请内容」：新表单按所选资料展示，旧表单保持原样
function adminApplyDetail(r) {
  const aiList = `
    <ul style="margin:6px 0;">
      <li>${r.wantTianka ? '✅' : '⭕'} AI账号天卡</li>
      <li>${r.wantCoze ? '✅' : '⭕'} 扣子平台卡密</li>
      <li>${r.wantQuota ? '✅' : '⭕'} AI额度</li>
      <li>${r.wantMma ? '✅' : '⭕'} MMA兑换码</li>
    </ul>`;
  const p = r.product ? PRODUCTS[r.product] : null;
  if (p) {
    const card = p.kbCard ? KB_CARDS[p.kbCard] : null;
    const n = [r.wantTianka, r.wantCoze, r.wantQuota, r.wantMma].filter(Boolean).length;
    return `
    <p><strong>领取资料：</strong><span style="background:#fff5dd;color:#8a5a00;padding:2px 10px;border-radius:10px;font-weight:bold;">${p.name}</span></p>
    ${card ? `<p><strong>发放卡密：</strong>${card.name}</p>` : ''}
    ${p.ai ? `<p><strong>AI 服务：</strong>已选 ${n} 项（该档最多 ${p.ai} 项）</p>${aiList}` : ''}
    <p style="font-size:13px;color:#8a5a00;">${r.product === 'like' ? '请核对截图能看清 9 条视频已点赞后再通过。' : '请核对截图金额与所选资料一致后再通过。'}</p>`;
  }
  if (r.applyType === 'card') {
    return `
    <p><strong>申请类型：</strong><span style="background:#fff5dd;color:#8a5a00;padding:2px 10px;border-radius:10px;font-weight:bold;">卡密兑换</span></p>
    <p><strong>兑换：</strong>${KB_CARDS[r.kbCard].name}</p>
    <p style="font-size:13px;color:#8a5a00;">请核对截图金额与所选卡密一致后再通过。</p>`;
  }
  return `
    <p><strong>申请类型：</strong>AI 服务领取</p>
    <p><strong>选择权益：</strong></p>${aiList}`;
}

// ============================================================
// ② 管理员审核 - 发放四种权益
// ============================================================
async function handleReview(request, env, corsHeaders) {
  const url = new URL(request.url);
  const applyId = url.searchParams.get('id');
  const action  = url.searchParams.get('action');
  const secret  = url.searchParams.get('secret');

  if (secret !== env.ADMIN_SECRET) {
    return new Response('Forbidden', { status: 403 });
  }
  if (!applyId || !action) {
    return new Response('Missing params', { status: 400 });
  }

  const raw = await env.BZD_KV.get(`${PENDING_PREFIX}${applyId}`);
  if (!raw) {
    return htmlPage('❌ 申请不存在或已过期');
  }
  const record = JSON.parse(raw);

  // 已审核通过的申请 — 无论 view 还是重复点 approve，都直接展示已发放的权益
  if (record.status === 'approved') {
    return viewBenefitsPage(record);
  }
  if (record.status === 'rejected') {
    return htmlPage('ℹ️ 该申请已被拒绝');
  }
  // 此处 status 必为 pending
  if (action === 'view') {
    return htmlPage('ℹ️ 申请审核中，请等待管理员处理');
  }

  if (action === 'reject') {
    record.status = 'rejected';
    await env.BZD_KV.put(`${PENDING_PREFIX}${applyId}`, JSON.stringify(record), { expirationTtl: 60 * 60 * 72 });
    try {
      await sendEmail(env, {
        to: record.userEmail,
        subject: '【BZD数模社】您的资料申请结果',
        html: rejectEmailHtml(record.userEmail),
      });
    } catch (e) {
      return htmlPage(`⚠️ 已标记为拒绝，但通知邮件发送失败：${e.message}<br><br>请手动告知用户 ${record.userEmail}`);
    }
    return htmlPage('✅ 已拒绝，通知邮件已发送给用户');
  }

  // 批准前检查该邮箱近期是否已有发放记录，避免重复申请被误点通过
  const confirmed = url.searchParams.get('confirm') === '1';
  if (!confirmed) {
    const dupes = await findApprovedByEmail(env, record.userEmail, applyId);
    if (dupes.length > 0) {
      return duplicateWarningPage(record, dupes, applyId, env.ADMIN_SECRET);
    }
  }

  const anyAi = record.wantTianka || record.wantCoze || record.wantQuota || record.wantMma;

  // 先确认所需的每种 AI 权益都还有库存；有一项缺货就整单不发（卡密和其他 AI 码都不动），补货后再点「通过」
  const outOfStock = [];
  for (const [flag, listKey, label] of AI_LISTS) {
    if (record[flag] && (await aiStockLeft(env, listKey)) < 1) outOfStock.push(label);
  }
  if (outOfStock.length) {
    return htmlPage(`⚠️ <strong>${outOfStock.join('、')}</strong> 库存已发完，本次未发放（卡密和其他 AI 权益都没有动）。<br><br>补货后重新点击邮件里的「通过」即可，申请仍保留 72 小时。`);
  }
  if (record.kbCard && !anyAi) {
    return approveCardRedeem(env, record, applyId);
  }

  // 卡密 + AI 服务一起发（新表单的赛中资料）：先取卡密，库存不足就整单不发，AI 权益也不动
  let kbCode = null;
  const kbInfo = record.kbCard ? KB_CARDS[record.kbCard] : null;
  if (record.kbCard) {
    if (!kbInfo) {
      return htmlPage('❌ 申请里的卡密类型无效，请拒绝后让用户重新提交');
    }
    kbCode = await takeNextCard(env, kbInfo.list);
    if (!kbCode) {
      return htmlPage(`⚠️ <strong>${kbInfo.name}</strong> 库存已发完，本次卡密和 AI 权益都未发放。<br><br>补货后重新点击邮件里的「通过」即可，申请仍保留 72 小时。`);
    }
    record.kbCode = kbCode;
  }

  // 批准 - 获取四种权益
  const tianka = record.wantTianka ? await getNextItem(env, 'TIANKA_LIST') : null;
  const cozeMi = record.wantCoze   ? await getNextItem(env, 'COZE_LIST')   : null;
  const quota  = record.wantQuota  ? await getNextItem(env, 'QUOTA_LIST')  : null;
  const mma    = record.wantMma    ? await getNextItem(env, 'MMA_LIST')    : null;

  record.status = 'approved';
  record.tianka = tianka;
  record.cozeMi = cozeMi;
  record.quota = quota;
  record.mma = mma;

  // 先落库再发邮件：卡密已从列表取出并推进索引，必须保证可回查，
  // 否则邮件失败会连带把卡密吞掉（管理员看不到、用户收不到）
  await env.BZD_KV.put(`${PENDING_PREFIX}${applyId}`, JSON.stringify(record), { expirationTtl: 60 * 60 * 72 });

  // 邮件失败不能影响卡密交付 —— 记录失败原因，仍把卡密展示给管理员手动补发
  let mailError = null;
  try {
    const productName = record.productName || '完整版';
    await sendEmail(env, {
      to: record.userEmail,
      subject: `【BZD数模社】✅ 您的${productName}权益已发放`,
      html: approveEmailHtml(record.userEmail, tianka, cozeMi, quota, mma, { productName: record.productName, card: kbInfo, code: kbCode }),
    });
  } catch (e) {
    mailError = e.message;
    console.log(`邮件发送失败（卡密已保留，可在审核页查看）: ${e.message}`);
    record.mailError = mailError;
    await env.BZD_KV.put(`${PENDING_PREFIX}${applyId}`, JSON.stringify(record), { expirationTtl: 60 * 60 * 72 });
  }

  return viewBenefitsPage(record, mailError);
}

// ============================================================
// 卡密兑换 - 审核通过后发一张知识库 / 赛中资料卡密
// ============================================================
async function approveCardRedeem(env, record, applyId) {
  const card = KB_CARDS[record.kbCard];
  if (!card) {
    return htmlPage('❌ 申请里的卡密类型无效，请拒绝后让用户重新提交');
  }
  const code = await takeNextCard(env, card.list);
  if (!code) {
    return htmlPage(`⚠️ <strong>${card.name}</strong> 库存已发完，本次未发放。<br><br>补货后重新点击邮件里的「通过」即可，申请仍保留 72 小时。`);
  }

  record.status = 'approved';
  record.kbCode = code;
  await env.BZD_KV.put(`${PENDING_PREFIX}${applyId}`, JSON.stringify(record), { expirationTtl: 60 * 60 * 72 });

  let mailError = null;
  try {
    // 文库 / 智库会员附讨论交流群二维码；赛中资料卡不附
    const isMember = record.kbCard === 'wenku' || record.kbCard === 'zhiku';
    const qr = isMember ? await kbGroupQr(env) : null;
    await sendEmail(env, {
      to: record.userEmail,
      subject: `【BZD数模社】✅ 您的${card.name}卡密已发放`,
      html: cardEmailHtml(card, code, isMember ? groupBlockHtml(qr) : ''),
      attachments: qr ? [qr.attachment] : undefined,
    });
  } catch (e) {
    mailError = e.message;
    record.mailError = mailError;
    await env.BZD_KV.put(`${PENDING_PREFIX}${applyId}`, JSON.stringify(record), { expirationTtl: 60 * 60 * 72 });
  }
  return viewBenefitsPage(record, mailError);
}

// ============================================================
// 文库 / 智库会员的讨论交流群二维码（微信群码 7 天过期）
//   KV `KB_GROUP_QR`        = 二维码 PNG 的 base64（不带 data: 前缀）
//   KV `KB_GROUP_QR_EXPIRES`= 过期时间 ISO，例如 2026-12-08T00:00:00+08:00
// 换新码：只改这两个 KV，不用重新部署。过期或没配置时邮件改写「加微信 bzdsxjm521 拉群」
// ============================================================
const GROUP_QR_CID = 'bzd-kb-group-qr';
async function kbGroupQr(env) {
  const [b64, exp] = await Promise.all([env.BZD_KV.get('KB_GROUP_QR'), env.BZD_KV.get('KB_GROUP_QR_EXPIRES')]);
  const expMs = exp ? Date.parse(exp) : NaN;
  if (!b64 || !(expMs > Date.now())) return null;
  const d = new Date(expMs + 8 * 3600 * 1000); // 显示用北京时间
  return {
    attachment: { filename: 'BZD数模知识库交流群.png', content: b64, content_id: GROUP_QR_CID },
    until: `${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日`,
  };
}

function groupBlockHtml(qr) {
  if (qr) {
    return `
    <div style="background:white;border:1.5px solid #c0d4ef;border-radius:8px;padding:20px;margin:16px 0;text-align:center;">
      <h3 style="color:#0a2d6e;margin:0 0 6px;font-size:16px;">💬 数模知识库 · 讨论交流群</h3>
      <p style="margin:0 0 12px;font-size:13px;color:#3a5080;">微信扫码加入，资料更新、使用答疑都在群里</p>
      <img src="cid:${GROUP_QR_CID}" alt="数模知识库-BZD数模社 微信群二维码" width="240" style="display:block;margin:0 auto;width:240px;max-width:100%;height:auto;border-radius:8px;">
      <p style="margin:10px 0 0;font-size:12px;color:#6080a8;">二维码 ${qr.until}前有效；过期或扫不进，请加微信 <strong>bzdsxjm521</strong> 拉你进群</p>
    </div>`;
  }
  return `
    <div style="background:white;border:1.5px solid #c0d4ef;border-radius:8px;padding:16px 20px;margin:16px 0;">
      <p style="margin:0;font-size:14px;color:#0a2d6e;"><strong>💬 数模知识库 · 讨论交流群：</strong>请加微信 <strong>bzdsxjm521</strong>，备注「知识库会员」，拉你进群。</p>
    </div>`;
}

// 严格按顺序取号，发完即停，绝不回到第 1 行重发
async function takeNextCard(env, listKey) {
  const listStr = await env.BZD_KV.get(listKey);
  if (!listStr) return null;
  const list = listStr.split('\n').map(x => x.trim()).filter(x => x);
  const indexKey = `${listKey}_INDEX`;
  const idx = parseInt(await env.BZD_KV.get(indexKey) || '0');
  if (!(idx >= 0) || idx >= list.length) return null;
  await env.BZD_KV.put(indexKey, String(idx + 1));
  return list[idx];
}

function cardEmailHtml(card, code, extraHtml = '') {
  return `
<div style="font-family:'Microsoft YaHei',sans-serif;max-width:600px;margin:0 auto;">
  <div style="background:linear-gradient(135deg,#0a2d6e,#1a4fa8);color:white;padding:28px;border-radius:10px 10px 0 0;text-align:center;">
    <h1 style="margin:0;font-size:24px;letter-spacing:3px;">BZD 数模社</h1>
    <p style="margin:8px 0 0;color:#cfe0ff;font-size:14px;">${card.name} · 卡密已发放</p>
  </div>
  <div style="background:#f0f6ff;padding:24px;border:1px solid #c0d4ef;">
    <p style="color:#0a2d6e;font-size:15px;">亲爱的同学，您好！</p>
    <p style="color:#3a5080;">您的购买记录审核已通过，以下是您的 <strong>${card.name}</strong> 卡密：</p>
    <div style="background:white;border:1.5px solid #c0d4ef;border-radius:8px;padding:20px;margin:16px 0;">
      <p style="margin:6px 0;"><strong>卡密：</strong><code style="background:#f0f6ff;padding:4px 12px;border-radius:4px;font-size:16px;color:#c55a11;font-weight:bold;">${code}</code></p>
      <p style="margin:6px 0;"><strong>使用地址：</strong><a href="https://kb.bzdshumo.com/?entry=${card.entry}" style="color:#1a4fa8;">https://kb.bzdshumo.com/?entry=${card.entry}</a></p>
      <p style="margin:6px 0;"><strong>有效期：</strong>${card.note}</p>
      <p style="margin:10px 0 0;font-size:12px;color:#6080a8;">打开上面的地址，输入卡密即可登录 BZD 数模知识库。</p>
    </div>
    ${extraHtml}
    <div style="background:#fff8e8;border-left:4px solid #f5a623;padding:12px 16px;border-radius:0 6px 6px 0;margin:16px 0;">
      <p style="margin:0;font-size:13px;color:#5a4000;">
        💡 <strong>温馨提示：</strong>卡密仅限本人使用，每张最多 2 台设备同时登录，请勿转发他人，外泄的卡密会被停用。如遇问题请加微信 <strong>bzdsxjm521</strong>
      </p>
    </div>
  </div>
  <div style="background:#0a2d6e;color:#90b8f0;padding:16px;text-align:center;border-radius:0 0 10px 10px;font-size:12px;">
    BZD 数模社 · 一次建模 终生受益 · bzdshumo.com
  </div>
</div>`;
}

// ============================================================
// 重复申请检测 - 同一邮箱是否已有审核通过的记录
// ============================================================
async function findApprovedByEmail(env, email, excludeApplyId) {
  const list = await env.BZD_KV.list({ prefix: PENDING_PREFIX });
  const dupes = [];
  for (const key of list.keys) {
    const id = key.name.slice(PENDING_PREFIX.length);
    if (id === excludeApplyId) continue;
    const raw = await env.BZD_KV.get(key.name);
    if (!raw) continue;
    const r = JSON.parse(raw);
    if (r.status === 'approved' && r.userEmail === email) {
      dupes.push(r);
    }
  }
  return dupes;
}

function duplicateWarningPage(record, dupes, applyId, secret) {
  const rows = dupes.map(d => `
    <div class="benefit-item">
      <strong>申请ID：</strong>${d.applyId}<br>
      <strong>发放时间：</strong>${d.createdAt}<br>
      ${d.tianka ? `<strong>AI天卡：</strong><code>${d.tianka}</code><br>` : ''}
      ${d.cozeMi ? `<strong>扣子卡密：</strong><code>${d.cozeMi}</code><br>` : ''}
      ${d.quota ? `<strong>AI额度：</strong><code>${d.quota}</code><br>` : ''}
      ${d.mma ? `<strong>MMA兑换码：</strong><code>${d.mma}</code><br>` : ''}
      ${d.kbCode ? `<strong>${(KB_CARDS[d.kbCard] || {}).name || '知识库卡密'}：</strong><code>${d.kbCode}</code><br>` : ''}
    </div>`).join('');

  return new Response(`
<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>重复申请提醒</title>
<style>
body{font-family:'Microsoft YaHei',sans-serif;background:#eef4fc;display:flex;
  align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;}
.box{background:white;border-radius:12px;padding:40px;max-width:600px;
  box-shadow:0 8px 24px rgba(10,45,110,.12);text-align:center;}
h2{margin-top:0;color:#c55a11;font-size:22px;}
.benefit-item{margin:16px 0;padding:12px;background:#f9fafb;border-left:3px solid #c55a11;
  border-radius:4px;text-align:left;font-size:13px;line-height:1.8;}
code{word-break:break-all;}
.btnrow{margin-top:24px;}
a.btn{display:inline-block;padding:12px 32px;border-radius:6px;text-decoration:none;
  font-weight:bold;font-size:15px;margin:0 8px;}
a.approve{background:#1a8a50;color:white;}
a.cancel{background:#eee;color:#666;}
</style></head><body>
<div class="box">
<h2>⚠️ 该邮箱已有发放记录</h2>
<p style="color:#5a4000;">邮箱 <strong>${record.userEmail}</strong> 此前已被批准过 ${dupes.length} 次，请核实是否为重复申请：</p>
${rows}
<div class="btnrow">
  <a class="btn approve" href="https://api.bzdshumo.com/api/review?id=${applyId}&action=approve&secret=${secret}&confirm=1">仍然发放</a>
  <a class="btn cancel" href="https://api.bzdshumo.com/api/review?id=${applyId}&action=reject&secret=${secret}">拒绝此次申请</a>
</div>
</div>
</body></html>`, { headers: { 'Content-Type': 'text/html;charset=UTF-8' } });
}

// ============================================================
// 获取下一个账号/权益 - 从 KV 按顺序分配
// ============================================================
// 四种 AI 权益：申请字段 → KV 列表
const AI_LISTS = [
  ['wantTianka', 'TIANKA_LIST', 'AI 天卡'],
  ['wantCoze',   'COZE_LIST',   '扣子卡密'],
  ['wantQuota',  'QUOTA_LIST',  'AI 额度'],
  ['wantMma',    'MMA_LIST',    'MMA 兑换码'],
];

// 某个 AI 列表还剩几个没发（列表不存在 / 索引异常都按 0 算）
async function aiStockLeft(env, listKey) {
  const listStr = await env.BZD_KV.get(listKey);
  if (!listStr) return 0;
  const n = listStr.split('\n').map(x => x.trim()).filter(x => x).length;
  const idx = parseInt(await env.BZD_KV.get(`${listKey}_INDEX`) || '0');
  return idx >= 0 ? Math.max(0, n - idx) : 0;
}

async function getNextItem(env, varName) {
  try {
    // 从 KV 读取列表
    const listStr = await env.BZD_KV.get(varName);
    if (!listStr) {
      return `权益列表(${varName})未配置，请联系客服 bzdsxjm521`;
    }

    const list = listStr.split('\n').map(x => x.trim()).filter(x => x);
    if (list.length === 0) {
      return '权益列表为空，请联系客服 bzdsxjm521';
    }

    // 获取当前索引（从 KV 读取）
    const indexKey = `${varName}_INDEX`;
    const idx = parseInt(await env.BZD_KV.get(indexKey) || '0');

    // 发完即停，绝不回到第 1 行重发（2026-12-01：MMA 曾因回绕把已发过的码再发给新用户）
    // 正常情况下审核前已用 aiStockLeft() 拦住，这里是最后一道保险
    if (!(idx >= 0) || idx >= list.length) {
      return `【${varName} 库存已发完，本项未发放，请联系客服 bzdsxjm521 补发】`;
    }

    const item = list[idx];
    // 使用后自动更新索引
    await env.BZD_KV.put(indexKey, String(idx + 1));

    return item;
  } catch (e) {
    return `获取失败(${e.message})，请联系客服 bzdsxjm521`;
  }
}

// ============================================================
// 邮件模板 - 四种权益
// ============================================================
function approveEmailHtml(email, tianka, cozeMi, quota, mma, opts = {}) {
  // opts.productName：新表单所选资料名；旧表单为空，沿用「完整版资料」措辞
  const what = opts.productName || '完整版资料';
  const isLike = opts.productName === PRODUCTS.like.name;
  return `
<div style="font-family:'Microsoft YaHei',sans-serif;max-width:600px;margin:0 auto;">
  <div style="background:linear-gradient(135deg,#0a2d6e,#1a4fa8);color:white;padding:28px;border-radius:10px 10px 0 0;text-align:center;">
    <h1 style="margin:0;font-size:24px;letter-spacing:3px;">BZD 数模社</h1>
    <p style="margin:8px 0 0;color:#cfe0ff;font-size:14px;">${what}权益已发放</p>
  </div>
  <div style="background:#f0f6ff;padding:24px;border:1px solid #c0d4ef;">
    <p style="color:#0a2d6e;font-size:15px;">亲爱的同学，您好！</p>
    <p style="color:#3a5080;">${isLike ? '感谢点赞支持！您的点赞截图审核已通过' : `您的 <strong>${what}</strong> 审核已通过`}，以下是您的专属权益：</p>

    ${opts.card && opts.code ? `
    <div style="background:white;border:1.5px solid #c0d4ef;border-radius:8px;padding:20px;margin:16px 0;">
      <h3 style="color:#0a2d6e;margin:0 0 12px;border-bottom:2px solid #3b7dd8;padding-bottom:8px;">
        📚 ${opts.card.name} 卡密
      </h3>
      <p style="margin:6px 0;"><strong>卡密：</strong><code style="background:#f0f6ff;padding:4px 12px;border-radius:4px;font-size:16px;color:#c55a11;font-weight:bold;">${opts.code}</code></p>
      <p style="margin:6px 0;"><strong>使用地址：</strong><a href="https://kb.bzdshumo.com/?entry=${opts.card.entry}" style="color:#1a4fa8;">https://kb.bzdshumo.com/?entry=${opts.card.entry}</a></p>
      <p style="margin:6px 0;"><strong>有效期：</strong>${opts.card.note}</p>
      <p style="margin:10px 0 0;font-size:12px;color:#6080a8;">打开上面的地址，输入卡密即可登录 BZD 数模知识库。卡密每张最多 2 台设备同时登录，请勿转发他人。</p>
    </div>` : ''}

    ${tianka ? `
    <div style="background:white;border:1.5px solid #c0d4ef;border-radius:8px;padding:20px;margin:16px 0;">
      <h3 style="color:#0a2d6e;margin:0 0 12px;border-bottom:2px solid #3b7dd8;padding-bottom:8px;">
        🤖 AI账号【GPT】（24小时有效）
      </h3>
      <p style="margin:6px 0;"><strong>登录网址：</strong><a href="http://aiforman.store" style="color:#1a4fa8;">http://aiforman.store</a></p>
      <p style="margin:6px 0;"><strong>兑换码：</strong><code style="background:#f0f6ff;padding:4px 12px;border-radius:4px;font-size:15px;color:#c55a11;font-weight:bold;">${tianka}</code></p>
      <p style="margin:10px 0 0;font-size:12px;color:#6080a8;">注册后填写兑换码登录，24小时使用权限。如时间不够可自行在网站补充。</p>
    </div>` : ''}

    ${cozeMi ? `
    <div style="background:white;border:1.5px solid #c0d4ef;border-radius:8px;padding:20px;margin:16px 0;">
      <h3 style="color:#0a2d6e;margin:0 0 12px;border-bottom:2px solid #3b7dd8;padding-bottom:8px;">
        📝 扣子平台卡密（论文直出 & 论文点评）
      </h3>
      <p style="margin:6px 0;"><strong>智能体地址：</strong><a href="https://www.coze.cn/store/project/7548130644564688906" style="color:#1a4fa8;">数学建模Agent</a></p>
      <p style="margin:6px 0;"><strong>卡密：</strong><code style="background:#f0f6ff;padding:4px 12px;border-radius:4px;font-size:16px;color:#1a8a50;font-weight:bold;">${cozeMi}</code></p>
      <p style="margin:6px 0;"><strong>教程文档：</strong><a href="https://www.kdocs.cn/l/crMxja9CnmTw" style="color:#1a4fa8;">点击查看</a></p>
      <p style="margin:6px 0;"><strong>论文点评Agent：</strong><a href="https://kk6mg46g36.coze.site/" style="color:#1a4fa8;">点击打开</a></p>
      <p style="margin:10px 0 0;font-size:12px;color:#6080a8;">使用前请先阅读教程。卡密不足可加微信 bzdsxjm521 购买（5元/次）</p>
    </div>` : ''}

    ${quota ? `
    <div style="background:white;border:1.5px solid #c0d4ef;border-radius:8px;padding:20px;margin:16px 0;">
      <h3 style="color:#0a2d6e;margin:0 0 12px;border-bottom:2px solid #3b7dd8;padding-bottom:8px;">
        💳 AI额度【27 美元】（包含 GPT、Claude、Gemini、Grok 等）
      </h3>
      <p style="margin:6px 0;"><strong>兑换链接：</strong><a href="https://kapibala.asia/sign-up?aff=bzdsxjm" style="color:#1a4fa8;">https://kapibala.asia/sign-up?aff=bzdsxjm</a></p>
      <p style="margin:6px 0;"><strong>兑换码：</strong><code style="background:#f0f6ff;padding:4px 12px;border-radius:4px;font-size:15px;color:#c55a11;font-weight:bold;">${quota}</code></p>
      <p style="margin:10px 0 0;font-size:12px;color:#6080a8;">注册后填写兑换码，即可获得美元额度。</p>
      <p style="margin:6px 0 0;font-size:12px;color:#6080a8;"><strong>售后群：</strong>1105624965</p>
    </div>` : ''}

    ${mma ? `
    <div style="background:white;border:1.5px solid #c0d4ef;border-radius:8px;padding:20px;margin:16px 0;">
      <h3 style="color:#0a2d6e;margin:0 0 12px;border-bottom:2px solid #3b7dd8;padding-bottom:8px;">
        🚀 MMA智能体（10000积分）
      </h3>
      <p style="margin:6px 0;"><strong>官网注册：</strong><a href="https://mathmodel.top/signup?ref=358JL76N" style="color:#1a4fa8;">https://mathmodel.top/signup?ref=358JL76N</a></p>
      <p style="margin:6px 0;"><strong>兑换码：</strong><code style="background:#f0f6ff;padding:4px 12px;border-radius:4px;font-size:15px;color:#c55a11;font-weight:bold;">${mma}</code></p>
      <p style="margin:10px 0 0;font-size:12px;color:#6080a8;">GitHub最多Star项目，自动化全流程1-3h生成PDF论文。注册后使用兑换码免费领取一万积分。</p>
    </div>` : ''}

    <div style="background:#fff8e8;border-left:4px solid #f5a623;padding:12px 16px;border-radius:0 6px 6px 0;margin:16px 0;">
      <p style="margin:0;font-size:13px;color:#5a4000;">
        💡 <strong>温馨提示：</strong>AI账号为共享账号请勿修改密码，卡密和兑换码仅供本人使用，请勿转发他人。如遇问题请加答疑群 <strong>1059114495</strong>
      </p>
    </div>
  </div>
  <div style="background:#0a2d6e;color:#90b8f0;padding:16px;text-align:center;border-radius:0 0 10px 10px;font-size:12px;">
    BZD 数模社 · 一次建模 终生受益 · bzdshumo.com
  </div>
</div>`;
}

function rejectEmailHtml(email) {
  return `
<div style="font-family:'Microsoft YaHei',sans-serif;max-width:600px;margin:0 auto;">
  <div style="background:#0a2d6e;color:white;padding:24px;border-radius:10px 10px 0 0;text-align:center;">
    <h2 style="margin:0;">BZD 数模社</h2>
  </div>
  <div style="padding:24px;background:#fff;">
    <p>同学您好，您提交的申请未能通过审核。</p>
    <p>可能原因：截图不清晰 / 所选资料与购买记录不符 / 订单金额不符 / 点赞截图不足 9 条。</p>
    <p>如有疑问请加微信 <strong>bzdsxjm521</strong> 联系客服。</p>
  </div>
  <div style="background:#0a2d6e;color:#90b8f0;padding:14px;text-align:center;border-radius:0 0 10px 10px;font-size:12px;">
    BZD 数模社 · bzdshumo.com
  </div>
</div>`;
}

function viewBenefitsPage(record, mailError) {
  const benefits = [];
  if (record.tianka) benefits.push(`🤖 <strong>AI天卡兑换码：</strong> <code style="background:#f0f6ff;padding:4px 12px;border-radius:4px;color:#c55a11;font-weight:bold;">${record.tianka}</code>`);
  if (record.cozeMi) benefits.push(`📝 <strong>扣子卡密：</strong> <code style="background:#f0f6ff;padding:4px 12px;border-radius:4px;color:#1a8a50;font-weight:bold;">${record.cozeMi}</code>`);
  if (record.quota) benefits.push(`💳 <strong>AI额度兑换码：</strong> <code style="background:#f0f6ff;padding:4px 12px;border-radius:4px;color:#c55a11;font-weight:bold;">${record.quota}</code>`);
  if (record.mma) benefits.push(`🚀 <strong>MMA兑换码：</strong> <code style="background:#f0f6ff;padding:4px 12px;border-radius:4px;color:#c55a11;font-weight:bold;">${record.mma}</code>`);
  if (record.kbCode) benefits.push(`📚 <strong>${(KB_CARDS[record.kbCard] || {}).name || '知识库卡密'}：</strong> <code style="background:#f0f6ff;padding:4px 12px;border-radius:4px;color:#c55a11;font-weight:bold;">${record.kbCode}</code>`);

  // 本次或此前发送失败 → 提示管理员手动转发，避免卡密被静默吞掉
  const failMsg = mailError || record.mailError;
  const isQuota = failMsg && /quota|429/i.test(failMsg);
  const warnBlock = failMsg ? `
<div class="mailfail">
  <strong>⚠️ 邮件未能自动发送${isQuota ? '（Resend 今日额度已用满）' : ''}</strong><br>
  卡密已<strong>正常分配并保存</strong>，请手动复制上方内容发送给：<br>
  <code style="display:block;margin:6px 0;user-select:all;">${record.userEmail}</code>
  ${isQuota ? '额度将于次日 UTC 00:00 重置，届时新申请可自动发送。' : ''}
  <div style="margin-top:8px;font-size:11px;color:#8a5a00;">失败原因：${failMsg}</div>
</div>` : '';

  return new Response(`
<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>权益发放确认</title>
<style>
body{font-family:'Microsoft YaHei',sans-serif;background:#eef4fc;display:flex;
  align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;}
.box{background:white;border-radius:12px;padding:40px;max-width:600px;
  box-shadow:0 8px 24px rgba(10,45,110,.12);text-align:center;}
h2{margin-top:0;color:#0a2d6e;font-size:24px;}
.success{color:#16a34a;font-size:18px;margin:20px 0;}
.benefit-item{margin:16px 0;padding:12px;background:#f9fafb;border-left:3px solid #2c5aa0;
  border-radius:4px;text-align:left;font-size:14px;}
code{display:block;margin-top:4px;word-break:break-all;}
.mailfail{margin:16px 0;padding:14px 16px;background:#fff8e8;border-left:4px solid #f5a623;
  border-radius:0 6px 6px 0;text-align:left;font-size:13px;color:#5a4000;line-height:1.8;}
.tips{color:#666;font-size:12px;margin-top:20px;padding:12px;background:#fff8e8;
  border-radius:6px;border-left:3px solid #f5a623;}
</style></head><body>
<div class="box">
<h2>${failMsg ? '⚠️ 权益已分配 · 邮件待手动发送' : '✅ 权益已发放'}</h2>
<div class="success">${failMsg ? '以下卡密已保留，请手动转发' : '感谢您的购买！以下是您的专属权益'}</div>
${benefits.map(b => `<div class="benefit-item">${b}</div>`).join('')}
${warnBlock}
<div class="tips">
💡 <strong>温馨提示：</strong><br>
• AI账号为共享账号，请勿修改密码<br>
• 卡密和兑换码仅供本人使用，请勿转发<br>
• 如遇问题请加微信 <strong>bzdsxjm521</strong> 或加群 <strong>1059114495</strong>
</div>
</div>
</body></html>`, { headers: { 'Content-Type': 'text/html;charset=UTF-8' } });
}

async function sendEmail(env, { to, subject, html, attachments }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: 'BZD数模社 <noreply@bzdshumo.com>',
      to: [to],
      subject,
      html,
      ...(attachments && attachments.length ? { attachments } : {}),
    }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Resend 发送失败: ${err}`);
  }
  return res.json();
}

async function handlePending(request, env, corsHeaders) {
  const url = new URL(request.url);
  if (url.searchParams.get('secret') !== env.ADMIN_SECRET) {
    return new Response('Forbidden', { status: 403 });
  }
  const list = await env.BZD_KV.list({ prefix: PENDING_PREFIX });
  const items = [];
  for (const key of list.keys) {
    const raw = await env.BZD_KV.get(key.name);
    if (raw) {
      const r = JSON.parse(raw);
      items.push({ applyId: r.applyId, userEmail: r.userEmail, applyType: r.applyType || 'ai', product: r.product || '', kbCard: r.kbCard || '', status: r.status, createdAt: r.createdAt });
    }
  }
  return json(items, 200, corsHeaders);
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

function htmlPage(content) {
  return new Response(`
<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>BZD审核系统</title>
<style>
body{font-family:'Microsoft YaHei',sans-serif;background:#f0f6ff;display:flex;
  align-items:center;justify-content:center;min-height:100vh;margin:0;}
.box{background:white;border-radius:10px;padding:40px;max-width:500px;
  box-shadow:0 8px 24px rgba(10,45,110,.12);text-align:center;color:#0a2d6e;}
h2{margin-top:0;}
</style></head><body>
<div class="box"><h2>BZD 数模社 · 审核系统</h2><p>${content}</p></div>
</body></html>`, {
    headers: { 'Content-Type': 'text/html;charset=UTF-8' },
  });
}
