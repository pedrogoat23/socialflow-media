// Robô que posta os Reels da @britney_girlfit pelo GitHub Actions: funciona com o Mac desligado.
//
// SEGURANÇA
//  - Todo o código que roda aqui fica em .github/workflows/. O token da Central (sem a permissão "Workflows")
//    não consegue mudar nada nesta pasta, então não consegue trocar o código para roubar o IG_TOKEN.
//  - Só usa módulos do próprio Node ("node:..."): nada de npm, nada de arquivo de fora desta pasta.
//  - Os arquivos do ramo "estado" (escritos pela Central) são só DADOS: lidos com JSON.parse, conferidos,
//    nunca executados. O IG_TOKEN só vai para graph.facebook.com (endereço fixo aqui no código).
//  - O token nunca é impresso. O GitHub também troca o valor por *** se ele aparecer num log.
//
// RAMOS DO REPOSITÓRIO
//  - main:   este robô (só ele).
//  - midia:  vídeos e capas (o GitHub Pages publica este ramo). A Meta baixa o vídeo daqui.
//  - estado: config.json, agenda/<id>.json (Central escreve), andamento/<id>.json, postados/<id>.json,
//            limpar/<id>.json e status/ultima-rodada.json (o robô escreve). Um arquivo por post: sem conflito.
//
// CADA RODADA (a cada 5 min, uma por vez):
//  para cada post da agenda com horário vencido: cria o contêiner de REELS, espera ficar FINISHED (até 5 min),
//  marca "publicando", publica, grava postados/<id>.json e apaga vídeo, capa e a agenda.
//  Mais de 3 h atrasado: não posta ("atrasado"). Até 3 tentativas (a 1ª + 2). Modo teste: faz tudo menos publicar.
import { setTimeout as esperar } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const MIN = 60e3;
const H = 60 * MIN;
export const REGRAS = { atrasoMax: 3 * H, tentativasMax: 3, esperaContainer: 5 * MIN, sinalDeVida: 55 * MIN, containerValido: 23 * H };
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const ARQ_RE = /^m\/[A-Za-z0-9_-]{1,100}\/(video\.mp4|capa\.jpg)$/;
const GRAPH = 'https://graph.facebook.com/v27.0';

export async function rodada({
  igToken, ghToken, repo, ghApi = 'https://api.github.com', graph = GRAPH, forcarTeste = false,
  agora = () => Date.now(), log = console.log, pausa = 10000, workflow = 'postar.yml', pagesBase: pagesTeste = null,
} = {}) {
  if (!igToken) throw new Error('Falta o segredo IG_TOKEN.');
  if (!ghToken || !/^[\w.-]+\/[\w.-]+$/.test(String(repo || ''))) throw new Error('Falta o GITHUB_TOKEN ou o nome do repositório.');
  const [dono, nomeRepo] = repo.split('/');
  // de onde a Meta pode baixar: só o GitHub Pages deste repositório (pagesTeste: só nos testes, nunca no GitHub)
  const pagesBase = pagesTeste || `https://${dono.toLowerCase()}.github.io/${nomeRepo}/`;
  const limpo = (s) => String(s == null ? '' : s).split(igToken).join('***').split(ghToken).join('***').slice(0, 300);
  const resumo = { vistos: 0, postados: 0, testes: 0, atrasados: 0, falhas: 0, esperando: 0 };

  // ---------- GitHub ----------
  async function gh(method, path, body) {
    const r = await fetch(`${ghApi}${path}`, {
      method,
      headers: { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'robo-reels', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60000),
    });
    let j = null;
    try { j = await r.json(); } catch { /* sem corpo */ }
    return { ok: r.ok, status: r.status, body: j };
  }
  async function lerRamo(ramo) {
    const ref = await gh('GET', `/repos/${repo}/git/ref/heads/${ramo}`);
    if (ref.status === 404) return null;
    if (!ref.ok) throw new Error(`GitHub: não li o ramo ${ramo} (${ref.status}).`);
    const cm = await gh('GET', `/repos/${repo}/git/commits/${ref.body.object.sha}`);
    if (!cm.ok) throw new Error(`GitHub: não li o commit do ramo ${ramo} (${cm.status}).`);
    const tr = await gh('GET', `/repos/${repo}/git/trees/${cm.body.tree.sha}?recursive=1`);
    if (!tr.ok) throw new Error(`GitHub: não li os arquivos do ramo ${ramo} (${tr.status}).`);
    const arquivos = new Map();
    for (const x of tr.body.tree || []) if (x.type === 'blob') arquivos.set(x.path, x.sha);
    return { head: ref.body.object.sha, tree: cm.body.tree.sha, arquivos };
  }
  async function lerJson(sha) {
    const b = await gh('GET', `/repos/${repo}/git/blobs/${sha}`);
    if (!b.ok) throw new Error(`GitHub: não li um arquivo (${b.status}).`);
    return JSON.parse(Buffer.from(b.body.content, 'base64').toString('utf8'));
  }
  // Grava (ou apaga, com null) vários arquivos num commit só. É o "pull --rebase antes do push" pela API:
  // cada tentativa relê o ramo e monta o commit em cima do último; se alguém gravou no meio, o GitHub
  // recusa (422) e refaz. Nunca força.
  async function gravar(ramo, mudancas, mensagem) {
    for (let t = 0; t < 6; t += 1) {
      const r = await lerRamo(ramo);
      if (!r) throw new Error(`GitHub: o ramo ${ramo} não existe.`);
      const tree = [];
      for (const [p, v] of Object.entries(mudancas)) {
        if (v === null) { if (r.arquivos.has(p)) tree.push({ path: p, mode: '100644', type: 'blob', sha: null }); continue; }
        tree.push({ path: p, mode: '100644', type: 'blob', content: typeof v === 'string' ? v : `${JSON.stringify(v, null, 2)}\n` });
      }
      if (!tree.length) return null;
      const nt = await gh('POST', `/repos/${repo}/git/trees`, { base_tree: r.tree, tree });
      if (!nt.ok) throw new Error(`GitHub: não montei o commit (${nt.status}).`);
      const nc = await gh('POST', `/repos/${repo}/git/commits`, { message: mensagem, tree: nt.body.sha, parents: [r.head] });
      if (!nc.ok) throw new Error(`GitHub: não criei o commit (${nc.status}).`);
      const up = await gh('PATCH', `/repos/${repo}/git/refs/heads/${ramo}`, { sha: nc.body.sha, force: false });
      if (up.ok) return nc.body.sha;
      if (up.status !== 422) throw new Error(`GitHub: não gravei no ramo ${ramo} (${up.status}).`);
      await esperar(500 + t * 700); // outro gravou no meio: refaz em cima do novo
    }
    throw new Error(`GitHub: o ramo ${ramo} mudou demais enquanto eu gravava.`);
  }

  // ---------- Instagram (graph.facebook.com) ----------
  async function ig(method, path, campos) {
    let r;
    try {
      r = await fetch(`${graph}${path}`, {
        method, headers: { Authorization: `Bearer ${igToken}`, ...(campos ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
        body: campos ? new URLSearchParams(campos) : undefined, signal: AbortSignal.timeout(60000),
      });
    } catch (e) { return { ok: false, rede: true, erro: `sem resposta do Instagram (${limpo(e.message)})` }; }
    let j = null;
    try { j = await r.json(); } catch { /* sem corpo */ }
    const e = j && j.error;
    return { ok: r.ok && !e, status: r.status, body: j, erro: e ? limpo(`${e.message || 'erro'} (código ${e.code}${e.error_subcode ? `/${e.error_subcode}` : ''})`) : r.ok ? null : `HTTP ${r.status}`, tokenRuim: !!(e && e.code === 190) };
  }
  const statusContainer = async (id) => { const r = await ig('GET', `/${id}?fields=status_code,status`); return r.ok ? r.body.status_code : null; };
  async function procurarNoPerfil(igUser, legenda, desde) {
    const r = await ig('GET', `/${igUser}/media?fields=id,caption,permalink,timestamp&limit=15`);
    if (!r.ok) return null;
    const alvo = String(legenda || '').trim();
    const m = (r.body.data || []).find((x) => String(x.caption || '').trim() === alvo && Date.parse(x.timestamp) >= desde);
    return m ? { media_id: m.id, link: m.permalink || null, hora_real: m.timestamp } : null;
  }

  // ---------- começo ----------
  const t0 = agora();
  const estado = await lerRamo('estado');
  if (!estado) { log('O ramo "estado" ainda não existe: nada a fazer.'); return resumo; }
  const cfg = estado.arquivos.has('config.json') ? await lerJson(estado.arquivos.get('config.json')) : {};
  const igUser = String(cfg.ig_user_id || '');
  if (!/^\d{5,30}$/.test(igUser)) throw new Error('config.json sem o id da conta do Instagram (ig_user_id).');
  const modoReal = cfg.modo === 'real' && !forcarTeste;
  log(`Modo: ${modoReal ? 'REAL (publica)' : 'TESTE (faz tudo, menos publicar)'}${forcarTeste ? ' — pedido no disparo manual' : ''}.`);

  const midiaDe = (ag) => (Array.isArray(ag.arquivos) ? ag.arquivos : []).filter((p) => typeof p === 'string' && ARQ_RE.test(p) && !p.includes('..'));
  async function apagarMidia(id, arquivos) {
    if (!arquivos.length) return true;
    try {
      await gravar('midia', Object.fromEntries(arquivos.map((p) => [p, null])), `robô: apaga vídeo e capa de ${id}`);
      return true;
    } catch (e) { log(`  ${id}: não apaguei o vídeo agora (${limpo(e.message)}); tento na próxima rodada.`); return false; }
  }
  async function finalizar(id, ag, res) {
    const arquivos = midiaDe(ag);
    await gravar('estado', {
      [`postados/${id}.json`]: { id, target_id: ag.target_id || null, horario: ag.horario || null, ...res, em: new Date(agora()).toISOString() },
      [`agenda/${id}.json`]: null, [`andamento/${id}.json`]: null,
      ...(arquivos.length ? { [`limpar/${id}.json`]: { arquivos } } : {}),
    }, `robô: ${id} ${res.estado}`);
    if (await apagarMidia(id, arquivos) && arquivos.length) await gravar('estado', { [`limpar/${id}.json`]: null }, `robô: ${id} limpo`);
  }
  async function falhou(id, ag, an, erro, tokenRuim = false) {
    const tentativas = (Number(an.tentativas) || 0) + 1;
    if (tentativas >= REGRAS.tentativasMax || tokenRuim) {
      log(`  ${id}: FALHOU de vez (${tentativas} tentativa${tentativas > 1 ? 's' : ''}): ${erro}`);
      resumo.falhas += 1;
      return finalizar(id, ag, { estado: 'falhou', erro, tentativas });
    }
    log(`  ${id}: falhou (tentativa ${tentativas} de ${REGRAS.tentativasMax}): ${erro}. Tento de novo na próxima rodada.`);
    await gravar('estado', { [`andamento/${id}.json`]: { ...an, estado: 'tentar de novo', tentativas, ultimo_erro: erro, container: null, em: new Date(agora()).toISOString() } }, `robô: ${id} tentativa ${tentativas}`);
  }

  // um post da agenda
  async function processar(id) {
    const ag = await lerJson(estado.arquivos.get(`agenda/${id}.json`));
    const an = estado.arquivos.has(`andamento/${id}.json`) ? await lerJson(estado.arquivos.get(`andamento/${id}.json`)) : { tentativas: 0 };
    resumo.vistos += 1;
    const hor = Date.parse(ag.horario);
    const problema = !ID_RE.test(String(ag.id || '')) || ag.id !== id ? 'id inválido'
      : !Number.isFinite(hor) ? 'horário inválido'
        : typeof ag.video_url !== 'string' || !ag.video_url.startsWith(pagesBase) || !ARQ_RE.test(ag.video_url.slice(pagesBase.length)) ? 'link do vídeo fora do GitHub Pages deste repositório'
          : ag.cover_url && (typeof ag.cover_url !== 'string' || !ag.cover_url.startsWith(pagesBase) || !ARQ_RE.test(ag.cover_url.slice(pagesBase.length))) ? 'link da capa fora do GitHub Pages deste repositório'
            : typeof ag.legenda !== 'string' || ag.legenda.length > 2200 ? 'legenda inválida' : null;
    if (problema) { log(`  ${id}: agenda com problema (${problema}).`); resumo.falhas += 1; return finalizar(id, ag, { estado: 'falhou', erro: `Agenda com problema: ${problema}.` }); }
    const agoraMs = agora();
    if (agoraMs < hor) { resumo.esperando += 1; log(`  ${id}: horário ${ag.horario}, ainda não chegou.`); return; }
    const atraso = agoraMs - hor;
    const teste = !modoReal || ag.teste === true;

    // 1. uma rodada anterior morreu no meio da publicação? confere antes de qualquer coisa
    if (an.estado === 'publicando') {
      const st = an.container ? await statusContainer(an.container) : null;
      const achado = await procurarNoPerfil(igUser, ag.legenda, Date.parse(an.desde || ag.horario) - 15 * MIN);
      if (achado || st === 'PUBLISHED') {
        log(`  ${id}: a rodada anterior parou no meio, mas o Reel JÁ saiu. Não publico de novo.`);
        resumo.postados += 1;
        return finalizar(id, ag, { estado: 'postado', ...(achado || { media_id: null, link: null, hora_real: null }), obs: 'confirmado depois de uma rodada interrompida' });
      }
      log(`  ${id}: a rodada anterior parou no meio e o Reel NÃO saiu (contêiner ${st || 'sem resposta'}).`);
    }
    // 2. atrasado demais: não posta
    if (atraso > REGRAS.atrasoMax) {
      log(`  ${id}: ${Math.round(atraso / MIN)} min depois do horário (mais de 3 h). NÃO posto: volta para o pente.`);
      resumo.atrasados += 1;
      return finalizar(id, ag, { estado: 'atrasado', erro: `Passou ${Math.round(atraso / MIN)} min do horário (limite: 3 h).` });
    }
    // 3. contêiner (reaproveita o da rodada anterior, se ainda vale)
    let cont = an.container && agoraMs - Date.parse(an.container_criado || 0) < REGRAS.containerValido ? an.container : null;
    if (cont) {
      const st = await statusContainer(cont);
      if (st === 'ERROR' || st === 'EXPIRED') return falhou(id, ag, an, `O Instagram não processou o vídeo (${st}).`);
      if (st === 'PUBLISHED') { const ac = await procurarNoPerfil(igUser, ag.legenda, hor - 15 * MIN); resumo.postados += 1; return finalizar(id, ag, { estado: 'postado', ...(ac || { media_id: null, link: null, hora_real: null }) }); }
      log(`  ${id}: reaproveito o contêiner ${cont} (${st || 'sem resposta'}).`);
    } else {
      const campos = { media_type: 'REELS', video_url: ag.video_url, caption: ag.legenda, share_to_feed: 'true' };
      if (ag.cover_url) campos.cover_url = ag.cover_url;
      const c = await ig('POST', `/${igUser}/media`, campos);
      if (!c.ok) return falhou(id, ag, an, `não criei o contêiner: ${c.erro}`, c.tokenRuim);
      cont = c.body.id;
      log(`  ${id}: contêiner ${cont} criado (vídeo ${ag.video_url.slice(pagesBase.length)}${ag.cover_url ? ', com capa' : ''}, legenda de ${ag.legenda.length} caracteres).`);
      await gravar('estado', { [`andamento/${id}.json`]: { ...an, estado: 'processando', container: cont, container_criado: new Date(agoraMs).toISOString() } }, `robô: ${id} contêiner criado`);
    }
    // 4. espera o Instagram processar (até 5 min; se não der, continua na próxima rodada)
    let st = null;
    const fim = agora() + REGRAS.esperaContainer;
    for (;;) {
      st = await statusContainer(cont);
      if (st === 'FINISHED' || st === 'PUBLISHED' || st === 'ERROR' || st === 'EXPIRED') break;
      if (agora() >= fim) break;
      await esperar(pausa);
    }
    log(`  ${id}: contêiner ${st || 'sem resposta'}.`);
    if (st === 'ERROR' || st === 'EXPIRED') return falhou(id, ag, { ...an, container: null }, `O Instagram não processou o vídeo (${st}).`);
    if (st !== 'FINISHED' && st !== 'PUBLISHED') { resumo.esperando += 1; log(`  ${id}: o Instagram ainda está processando; continuo na próxima rodada.`); return; }
    // 5. modo teste: para aqui
    if (teste) {
      log(`  ${id}: MODO TESTE — tudo pronto para publicar, mas NÃO publiquei.`);
      resumo.testes += 1;
      return finalizar(id, ag, { estado: 'teste', container: cont, obs: 'Modo teste: contêiner pronto (FINISHED), publicação pulada.' });
    }
    // 6. já está no perfil? (proteção extra contra post repetido)
    const ja = await procurarNoPerfil(igUser, ag.legenda, hor - 15 * MIN);
    if (ja) { log(`  ${id}: um Reel com a mesma legenda já está no perfil. Não publico de novo.`); resumo.postados += 1; return finalizar(id, ag, { estado: 'postado', ...ja, obs: 'já estava no perfil' }); }
    // 7. marca "publicando" ANTES de publicar
    await gravar('estado', { [`andamento/${id}.json`]: { ...an, estado: 'publicando', container: cont, container_criado: an.container_criado || new Date(agoraMs).toISOString(), desde: new Date(agora()).toISOString() } }, `robô: ${id} publicando`);
    const p = await ig('POST', `/${igUser}/media_publish`, { creation_id: cont });
    if (!p.ok) {
      if (p.rede) { log(`  ${id}: sem resposta ao publicar; a próxima rodada confere no perfil antes de tentar de novo.`); return; }
      return falhou(id, ag, { ...an, container: cont, container_criado: an.container_criado || new Date(agoraMs).toISOString() }, `não publiquei: ${p.erro}`, p.tokenRuim);
    }
    const mediaId = p.body.id;
    const m = await ig('GET', `/${mediaId}?fields=permalink,timestamp`);
    log(`  ${id}: PUBLICADO ${m.ok && m.body.permalink ? m.body.permalink : `(id ${mediaId})`}.`);
    resumo.postados += 1;
    return finalizar(id, ag, { estado: 'postado', media_id: mediaId, link: m.ok ? m.body.permalink || null : null, hora_real: m.ok ? m.body.timestamp || new Date(agora()).toISOString() : new Date(agora()).toISOString(), container: cont });
  }

  // limpezas que ficaram para trás (vídeo que não deu para apagar na hora)
  for (const p of [...estado.arquivos.keys()].filter((x) => /^limpar\/[A-Za-z0-9_-]+\.json$/.test(x))) {
    const id = p.slice(7, -5);
    try {
      const l = await lerJson(estado.arquivos.get(p));
      if (await apagarMidia(id, midiaDe(l))) await gravar('estado', { [p]: null }, `robô: ${id} limpo`);
    } catch (e) { log(`  ${id}: limpeza falhou (${limpo(e.message)}).`); }
  }

  const ids = [...estado.arquivos.keys()].map((p) => /^agenda\/([A-Za-z0-9_-]+)\.json$/.exec(p)).filter(Boolean).map((m) => m[1]);
  log(`Agenda: ${ids.length} post(s).`);
  for (const id of ids.sort()) {
    try { await processar(id); } catch (e) { log(`  ${id}: erro nesta rodada (${limpo(e.message)}). Tento de novo na próxima.`); }
  }

  // sinal de vida: só 1 vez por hora (ou se o token mudou de estado)
  const st = estado.arquivos.has('status/ultima-rodada.json') ? await lerJson(estado.arquivos.get('status/ultima-rodada.json')).catch(() => ({})) : {};
  if (!st.em || agora() - Date.parse(st.em) >= REGRAS.sinalDeVida) {
    const tk = await ig('GET', `/${igUser}?fields=id,username`);
    const tokenOk = tk.ok;
    if (!tokenOk) { log(`O token do Instagram NÃO funcionou: ${tk.erro}`); resumo.falhas += 1; }
    await gravar('estado', { 'status/ultima-rodada.json': { em: new Date(agora()).toISOString(), token_ok: tokenOk, token_erro: tokenOk ? null : tk.erro, modo: modoReal ? 'real' : 'teste' } }, 'robô: sinal de vida');
    // o GitHub desliga tarefas agendadas de repositório público sem atividade por 60 dias: religa toda hora
    const en = await gh('PUT', `/repos/${repo}/actions/workflows/${workflow}/enable`);
    log(`Sinal de vida gravado. Token do Instagram: ${tokenOk ? 'ok' : 'COM PROBLEMA'}. Agendamento mantido ligado: ${en.ok ? 'sim' : `não (${en.status})`}.`);
  }
  log(`Fim: ${resumo.vistos} visto(s), ${resumo.postados} postado(s), ${resumo.testes} teste(s), ${resumo.atrasados} atrasado(s), ${resumo.falhas} falha(s), ${resumo.esperando} esperando. ${Math.round((agora() - t0) / 1000)} s.`);
  return resumo;
}

// rodando pelo GitHub Actions
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const r = await rodada({ igToken: process.env.IG_TOKEN, ghToken: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPOSITORY, ghApi: process.env.GITHUB_API_URL || undefined, forcarTeste: process.env.FORCAR_TESTE === '1' });
    if (r.falhas) { console.log('A rodada termina como FALHA (o GitHub manda e-mail).'); process.exit(1); }
  } catch (e) {
    console.log(`Erro: ${String(e.message || e).split(process.env.IG_TOKEN || '\u0000').join('***')}`);
    process.exit(1);
  }
}
