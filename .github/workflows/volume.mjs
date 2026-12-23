// Robô da linha "Insta Volume": posta carrosséis e Reels de fotos das contas de persona, manda o plano no direct
// pra quem comenta a palavra (SHAPE), 1 mensagem por pessoa em cada Reel, e lê o alcance de cada post com 24 h e 72 h. Funciona com o Mac desligado.
// É SEPARADO do robô da Britney (postar.mjs): outro arquivo, outros segredos, outra pasta no ramo "estado" (volume/).
//
// SEGURANÇA (igual ao postar.mjs)
//  - Todo o código fica em .github/workflows/: o token da Central não consegue mexer aqui.
//  - Só módulos do próprio Node. Os arquivos do ramo "estado" são só DADOS (JSON.parse, conferidos, nunca executados).
//  - Um token por conta, nos segredos IG_VOLUME_TOKEN_1 e IG_VOLUME_TOKEN_2. Só vão para graph.facebook.com. Nunca são impressos.
//
// RAMO "estado", pasta volume/ (Central escreve: config.json e agenda/; o resto é do robô):
//   config.json                      { modo, contas: { "1": { ig_user_id, usuario, parado, retomar_em, direct: { ligado, palavra, texto, respostas } } } }
//   agenda/<AAAAMMDDTHHMM>__<id>.json  um post marcado (o horário em UTC vai no nome: o robô só abre os que já venceram)
//   andamento/<id>.json  postados/<id>.json  metricas/<id>.json  limpar/<id>.json
//   contas/<n>.json                  pausa (spam, bloqueio, limite, token), último post, direct de hoje
//   direct/<n>.json                  comentários já respondidos (7 dias)
//   indice.json                      posts dos últimos 8 dias (para o direct e as métricas, sem abrir arquivo por arquivo)
//   status.json                      sinal de vida (1x por hora) e a versão deste robô (a Central só manda Reel com
//                                    música do Instagram quando a versão publicada aqui já sabe anexar a música)
//
// MÚSICA DO INSTAGRAM (versão 2, 16/12/2026): a agenda de um Reel pode trazer "audio": { id, audio_volume, video_volume }.
//   O robô manda isso em "audio_configuration" ao criar o contêiner (Instagram Audio API). O vídeo desses Reels vem SEM
//   trilha. Se o Instagram recusar, o robô NUNCA publica sem a música: o post termina como "falhou" com audio: true e a
//   Central passa o Reel para "postar à mão". Depois de publicar, lê media_audio_type (MUSIC ou ORIGINAL_SOUND).
//
// FREIOS (regras do Pedro, 13/12/2026)
//  - no máximo 1 post por conta por rodada e nunca 2 posts da mesma conta com menos de 50 min (a agenda já vem com 60);
//  - mais de 3 h atrasado: não posta;
//  - o Instagram devolveu spam, bloqueio de ação, limite ou token recusado: a conta PAUSA sozinha (contas/<n>.json)
//    e só volta quando o Pedro tocar em "Retomar" na Central;
//  - "Parar tudo" (parado: true no config): a conta não posta, não responde e não lê nada.
import { setTimeout as esperar } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const MIN = 60e3; const H = 60 * MIN; const DIA = 24 * H;
export const REGRAS = { atrasoMax: 3 * H, tentativasMax: 3, esperaContainer: 4 * MIN, distancia: 50 * MIN, directPorRodada: 15, directPorDia: 150, janelaDirect: 7 * DIA, insightsPorRodada: 10, guardar: 8 * DIA, sinalDeVida: 55 * MIN };
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const AG_RE = /^volume\/agenda\/(\d{8}T\d{4})__([A-Za-z0-9_-]{1,80})\.json$/;
const ARQ_RE = /^v\/[A-Za-z0-9_-]{1,100}\/(\d{1,2}\.jpg|video\.mp4|capa\.jpg)$/;
const GRAPH = 'https://graph.facebook.com/v27.0';
const SLOTS = ['1', '2'];
export const VERSAO = 2;   // 2 = sabe anexar música do Instagram (audio_configuration) e ler media_audio_type
const volumeOk = (v) => v === undefined || (Number.isInteger(v) && v >= 1 && v <= 100);
// A música da agenda é válida? (só números: nada daqui vira texto livre na chamada)
export const audioOk = (a) => !!a && typeof a === 'object' && /^\d{5,30}$/.test(String(a.id || '')) && volumeOk(a.audio_volume) && volumeOk(a.video_volume);

// O erro do Instagram pede para parar a conta? Devolve o motivo (ou null).
export function motivoDePausa(e) {
  if (!e) return null;
  const msg = String(e.message || ''); const c = Number(e.code); const s = Number(e.error_subcode);
  if (c === 190) return 'o token da conta foi recusado';
  if (c === 368 || [2207050, 2207051, 1404006, 1404102].includes(s) || /spam|action block|blocked|bloque|restrict|suspicious|temporarily/i.test(msg)) return 'o Instagram bloqueou a ação (spam ou restrição)';
  if ([4, 17, 32, 613, 80002].includes(c) || s === 2207042 || /rate limit|too many|limit reached|limite/i.test(msg)) return 'o Instagram avisou que passou do limite';
  if (c === 10 || c === 200) return 'falta permissão no token';
  return null;
}
const semAcento = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
export const pediu = (texto, palavra) => new RegExp(`(^|[^a-z0-9])${semAcento(palavra)}([^a-z0-9]|$)`).test(semAcento(texto));

export async function rodada({ tokens = {}, ghToken, repo, ghApi = 'https://api.github.com', graph = GRAPH, forcarTeste = false, agora = () => Date.now(), log = console.log, pausa = 8000, pagesBase: pagesTeste = null } = {}) {
  if (!ghToken || !/^[\w.-]+\/[\w.-]+$/.test(String(repo || ''))) throw new Error('Falta o GITHUB_TOKEN ou o nome do repositório.');
  const [dono, nomeRepo] = repo.split('/');
  const pagesBase = pagesTeste || `https://${dono.toLowerCase()}.github.io/${nomeRepo}/`;
  const segredos = [ghToken, ...Object.values(tokens)].filter(Boolean);
  const limpo = (s) => segredos.reduce((t, x) => t.split(x).join('***'), String(s == null ? '' : s)).slice(0, 300);
  const resumo = { postados: 0, testes: 0, atrasados: 0, falhas: 0, pausadas: 0, directs: 0, metricas: 0 };
  const iso = () => new Date(agora()).toISOString();

  // ---------- GitHub ----------
  async function gh(method, path, body) {
    const r = await fetch(`${ghApi}${path}`, { method, headers: { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'robo-volume', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60000) });
    let j = null; try { j = await r.json(); } catch { /* sem corpo */ }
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
    const arquivos = new Map(); for (const x of tr.body.tree || []) if (x.type === 'blob') arquivos.set(x.path, x.sha);
    return { head: ref.body.object.sha, tree: cm.body.tree.sha, arquivos };
  }
  async function lerJson(sha) {
    const b = await gh('GET', `/repos/${repo}/git/blobs/${sha}`);
    if (!b.ok) throw new Error(`GitHub: não li um arquivo (${b.status}).`);
    return JSON.parse(Buffer.from(b.body.content, 'base64').toString('utf8'));
  }
  // Grava (ou apaga, com null) vários arquivos num commit, sempre em cima do último (nunca força).
  async function gravar(ramo, mudancas, mensagem) {
    for (let t = 0; t < 6; t += 1) {
      const r = await lerRamo(ramo); if (!r) throw new Error(`GitHub: o ramo ${ramo} não existe.`);
      const tree = [];
      for (const [p, v] of Object.entries(mudancas)) {
        if (v === null) { if (r.arquivos.has(p)) tree.push({ path: p, mode: '100644', type: 'blob', sha: null }); continue; }
        tree.push({ path: p, mode: '100644', type: 'blob', content: `${JSON.stringify(v, null, 2)}\n` });
      }
      if (!tree.length) return null;
      const nt = await gh('POST', `/repos/${repo}/git/trees`, { base_tree: r.tree, tree });
      if (!nt.ok) throw new Error(`GitHub: não montei o commit (${nt.status}).`);
      const nc = await gh('POST', `/repos/${repo}/git/commits`, { message: mensagem, tree: nt.body.sha, parents: [r.head] });
      if (!nc.ok) throw new Error(`GitHub: não criei o commit (${nc.status}).`);
      const up = await gh('PATCH', `/repos/${repo}/git/refs/heads/${ramo}`, { sha: nc.body.sha, force: false });
      if (up.ok) return nc.body.sha;
      if (up.status !== 422) throw new Error(`GitHub: não gravei no ramo ${ramo} (${up.status}).`);
      await esperar(400 + t * 600);
    }
    throw new Error(`GitHub: o ramo ${ramo} mudou demais enquanto eu gravava.`);
  }

  // ---------- Instagram ----------
  async function ig(token, method, path, campos) {
    let r;
    try { r = await fetch(`${graph}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(campos ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, body: campos ? new URLSearchParams(campos) : undefined, signal: AbortSignal.timeout(60000) }); } catch (e) { return { ok: false, rede: true, erro: `sem resposta do Instagram (${limpo(e.message)})` }; }
    let j = null; try { j = await r.json(); } catch { /* sem corpo */ }
    const e = j && j.error;
    return { ok: r.ok && !e, status: r.status, body: j, bruto: e || null, erro: e ? limpo(`${e.message || 'erro'} (código ${e.code}${e.error_subcode ? `/${e.error_subcode}` : ''})`) : r.ok ? null : `HTTP ${r.status}`, pausa: motivoDePausa(e) };
  }

  const estado = await lerRamo('estado');
  if (!estado || !estado.arquivos.has('volume/config.json')) { log('Ainda não há contas de volume ligadas (volume/config.json): nada a fazer.'); return resumo; }
  const tem = (p) => estado.arquivos.has(p);
  const abrir = async (p, padrao) => (tem(p) ? lerJson(estado.arquivos.get(p)).catch(() => padrao) : padrao);
  const cfg = await abrir('volume/config.json', {});
  const modoReal = cfg.modo === 'real' && !forcarTeste;
  log(`Modo: ${modoReal ? 'REAL (publica)' : 'TESTE (faz tudo, menos publicar e mandar direct)'}.`);
  const indice = await abrir('volume/indice.json', { posts: {} });
  if (!indice.posts) indice.posts = {};
  const mudancas = {};   // tudo o que não é urgente vai num commit só, no fim da rodada

  const midiaDe = (ag) => (Array.isArray(ag.arquivos) ? ag.arquivos : []).filter((p) => typeof p === 'string' && ARQ_RE.test(p) && !p.includes('..'));
  async function finalizar(arqAgenda, id, ag, res) {
    const arquivos = midiaDe(ag);
    await gravar('estado', { [`volume/postados/${id}.json`]: { id, conta: String(ag.conta), tipo: ag.tipo, horario: ag.horario || null, palavra: ag.palavra || '', ...res, em: iso() }, [arqAgenda]: null, [`volume/andamento/${id}.json`]: null,
      ...(arquivos.length ? { [`volume/limpar/${id}.json`]: { arquivos } } : {}) }, `volume: ${id} ${res.estado}`);
    if (arquivos.length) { try { await gravar('midia', Object.fromEntries(arquivos.map((p) => [p, null])), `volume: apaga a mídia de ${id}`); await gravar('estado', { [`volume/limpar/${id}.json`]: null }, `volume: ${id} limpo`); } catch (e) { log(`  ${id}: não apaguei a mídia agora (${limpo(e.message)}).`); } }
  }
  async function procurarNoPerfil(token, igUser, legenda, desde) {
    const r = await ig(token, 'GET', `/${igUser}/media?fields=id,caption,permalink,timestamp,media_audio_type&limit=15`);
    if (!r.ok) return null;
    const m = (r.body.data || []).find((x) => String(x.caption || '').trim() === String(legenda || '').trim() && Date.parse(x.timestamp) >= desde);
    return m ? { media_id: m.id, link: m.permalink || null, hora_real: m.timestamp, ...(m.media_audio_type ? { audio_tipo: String(m.media_audio_type) } : {}) } : null;
  }

  for (const slot of SLOTS) {
    const c = (cfg.contas || {})[slot]; const token = tokens[slot];
    if (!c || !/^\d{5,30}$/.test(String(c.ig_user_id || ''))) continue;
    if (!token) { log(`Conta ${slot} (@${c.usuario || '?'}): falta o segredo IG_VOLUME_TOKEN_${slot}. Pulei.`); continue; }
    const igUser = String(c.ig_user_id);
    const arqConta = `volume/contas/${slot}.json`;
    const st = await abrir(arqConta, {}); let stMudou = false;
    const pausar = (motivo, erro) => { st.pausa = { motivo, erro: erro || null, em: iso() }; stMudou = true; resumo.pausadas += 1; log(`Conta ${slot} (@${c.usuario}): PAUSADA: ${motivo}. ${erro || ''}`); };
    // "Retomar" na Central (retomar_em mais novo que a pausa) tira a pausa
    if (st.pausa && c.retomar_em && Date.parse(c.retomar_em) > Date.parse(st.pausa.em)) { st.pausa = null; stMudou = true; log(`Conta ${slot}: pausa retirada pela Central.`); }
    const parada = c.parado === true || !!st.pausa;
    log(`Conta ${slot} (@${c.usuario}): ${c.parado ? 'PARADA pelo Pedro' : st.pausa ? `pausada (${st.pausa.motivo})` : 'ativa'}.`);

    // ---------- 1. posts vencidos ----------
    const vencidos = [...estado.arquivos.keys()].map((p) => AG_RE.exec(p)).filter(Boolean).map((m) => ({ arq: m[0], id: m[2], t: Date.parse(`${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T${m[1].slice(9, 11)}:${m[1].slice(11, 13)}:00Z`) }))
      .filter((x) => x.t <= agora()).sort((a, b) => a.t - b.t);
    let postouAgora = false;
    for (const v of vencidos) {
      let ag; try { ag = await lerJson(estado.arquivos.get(v.arq)); } catch { continue; }
      if (String(ag.conta) !== slot) continue;
      const id = v.id; const hor = Date.parse(ag.horario);
      const imgs = Array.isArray(ag.imagens) ? ag.imagens : [];
      const urlOk = (u) => typeof u === 'string' && u.startsWith(pagesBase) && ARQ_RE.test(u.slice(pagesBase.length));
      const problema = !ID_RE.test(String(ag.id || '')) || ag.id !== id ? 'id inválido' : !Number.isFinite(hor) ? 'horário inválido'
        : typeof ag.legenda !== 'string' || ag.legenda.length > 2200 ? 'legenda inválida'
          : ag.tipo === 'carrossel' ? (imgs.length < 2 || imgs.length > 10 || !imgs.every(urlOk) ? 'fotos fora do GitHub Pages deste repositório (ou fora de 2 a 10)' : null)
            : ag.tipo === 'reel' ? (!urlOk(ag.video_url) || (ag.cover_url && !urlOk(ag.cover_url)) ? 'vídeo fora do GitHub Pages deste repositório' : ag.audio != null && !audioOk(ag.audio) ? 'música inválida' : null) : 'tipo desconhecido';
      if (problema) { resumo.falhas += 1; await finalizar(v.arq, id, ag, { estado: 'falhou', erro: `Agenda com problema: ${problema}.` }); continue; }
      const atraso = agora() - hor;
      const an = await abrir(`volume/andamento/${id}.json`, { tentativas: 0 });
      // uma rodada anterior morreu no meio da publicação? confere antes de qualquer coisa
      if (an.estado === 'publicando') {
        const achado = await procurarNoPerfil(token, igUser, ag.legenda, Date.parse(an.desde || ag.horario) - 15 * MIN);
        if (achado) { resumo.postados += 1; indice.posts[id] = noIndice(achado.media_id, achado.hora_real || iso()); st.ultimo_post = iso(); stMudou = true; await finalizar(v.arq, id, ag, { estado: 'postado', ...achado, obs: 'confirmado depois de uma rodada interrompida' }); continue; }
      }
      if (atraso > REGRAS.atrasoMax) { resumo.atrasados += 1; log(`  ${id}: mais de 3 h atrasado. NÃO posto.`); await finalizar(v.arq, id, ag, { estado: 'atrasado', erro: `Passou ${Math.round(atraso / MIN)} min do horário (limite: 3 h).` }); continue; }
      if (parada) continue;                                   // conta parada: o post fica na agenda (e vence sozinho depois de 3 h)
      if (postouAgora) continue;                              // 1 post por conta por rodada
      if (st.ultimo_post && agora() - Date.parse(st.ultimo_post) < REGRAS.distancia) { log(`  ${id}: o último post desta conta saiu há menos de 50 min. Espero.`); continue; }
      const teste = !modoReal || ag.teste === true;
      const comAudio = ag.tipo === 'reel' && audioOk(ag.audio);
      const noIndice = (media_id, em) => ({ conta: slot, media_id, em, palavra: ag.palavra || '', ...(comAudio ? { musica: 'api' } : {}) });
      const falhou = async (erro, r) => {
        if (r && r.pausa) { pausar(r.pausa, erro); return; }   // spam, bloqueio, limite, token: para a conta; o post fica (e vence)
        const tentativas = (Number(an.tentativas) || 0) + 1;
        if (tentativas >= REGRAS.tentativasMax) { resumo.falhas += 1; log(`  ${id}: FALHOU de vez: ${erro}`); return finalizar(v.arq, id, ag, { estado: 'falhou', erro, tentativas, ...(comAudio ? { audio: true } : {}) }); }   // com música: a Central passa para "postar à mão"; nunca sai mudo
        log(`  ${id}: falhou (tentativa ${tentativas}): ${erro}`);
        await gravar('estado', { [`volume/andamento/${id}.json`]: { estado: 'tentar de novo', tentativas, ultimo_erro: erro, em: iso() } }, `volume: ${id} tentativa ${tentativas}`);
      };
      // contêiner
      let cont = an.container && agora() - Date.parse(an.container_criado || 0) < 20 * H ? an.container : null;
      if (!cont) {
        let campos;
        if (ag.tipo === 'carrossel') {
          const filhos = []; let ruim = null;
          for (const u of imgs) { const f = await ig(token, 'POST', `/${igUser}/media`, { image_url: u, is_carousel_item: 'true' }); if (!f.ok) { ruim = f; break; } filhos.push(f.body.id); }
          if (ruim) { await falhou(`não criei uma foto do carrossel: ${ruim.erro}`, ruim); if (st.pausa) break; continue; }
          campos = { media_type: 'CAROUSEL', children: filhos.join(','), caption: ag.legenda };
        } else {
          campos = { media_type: 'REELS', video_url: ag.video_url, caption: ag.legenda, share_to_feed: 'true' }; if (ag.cover_url) campos.cover_url = ag.cover_url;
          // música da biblioteca do Instagram: o vídeo vem sem trilha e o Instagram põe a música (começa do segundo 0)
          if (comAudio) campos.audio_configuration = JSON.stringify({ audio_id: String(ag.audio.id), audio_volume: ag.audio.audio_volume ?? 100, video_volume: ag.audio.video_volume ?? 1 });
        }
        const cr = await ig(token, 'POST', `/${igUser}/media`, campos);
        if (!cr.ok) { await falhou(`não criei o contêiner: ${cr.erro}`, cr); if (st.pausa) break; continue; }
        cont = cr.body.id;
        await gravar('estado', { [`volume/andamento/${id}.json`]: { ...an, estado: 'processando', container: cont, container_criado: iso() } }, `volume: ${id} contêiner criado`);
      }
      let sc = null; const fim = agora() + REGRAS.esperaContainer;
      for (;;) { const r = await ig(token, 'GET', `/${cont}?fields=status_code`); sc = r.ok ? r.body.status_code : null; if (['FINISHED', 'PUBLISHED', 'ERROR', 'EXPIRED'].includes(sc) || agora() >= fim) break; await esperar(pausa); }
      if (sc === 'ERROR' || sc === 'EXPIRED') { await falhou(`O Instagram não processou a mídia (${sc}).`, null); continue; }
      if (sc !== 'FINISHED' && sc !== 'PUBLISHED') { log(`  ${id}: o Instagram ainda está processando; continuo na próxima rodada.`); postouAgora = true; continue; }
      if (teste) { resumo.testes += 1; log(`  ${id}: MODO TESTE: tudo pronto (${ag.tipo}), mas NÃO publiquei.`); postouAgora = true; await finalizar(v.arq, id, ag, { estado: 'teste', container: cont, obs: comAudio ? 'Modo teste: o Instagram aceitou o Reel com a música; publicação pulada.' : 'Modo teste: contêiner pronto, publicação pulada.', ...(comAudio ? { com_audio: true } : {}) }); continue; }
      const ja = await procurarNoPerfil(token, igUser, ag.legenda, hor - 15 * MIN);
      if (ja) { resumo.postados += 1; indice.posts[id] = noIndice(ja.media_id, ja.hora_real || iso()); await finalizar(v.arq, id, ag, { estado: 'postado', ...ja, obs: 'já estava no perfil' }); continue; }
      await gravar('estado', { [`volume/andamento/${id}.json`]: { ...an, estado: 'publicando', container: cont, container_criado: an.container_criado || iso(), desde: iso() } }, `volume: ${id} publicando`);
      const pb = await ig(token, 'POST', `/${igUser}/media_publish`, { creation_id: cont });
      if (!pb.ok) { if (pb.rede) { log(`  ${id}: sem resposta ao publicar; a próxima rodada confere no perfil.`); postouAgora = true; continue; } await falhou(`não publiquei: ${pb.erro}`, pb); if (st.pausa) break; continue; }
      const m = await ig(token, 'GET', `/${pb.body.id}?fields=permalink,timestamp,media_audio_type`);
      resumo.postados += 1; postouAgora = true; st.ultimo_post = iso(); stMudou = true;
      indice.posts[id] = noIndice(pb.body.id, iso());
      const audioTipo = m.ok && m.body.media_audio_type ? String(m.body.media_audio_type) : null;   // MUSIC = saiu com a música; ORIGINAL_SOUND = saiu com o som do vídeo
      log(`  ${id}: PUBLICADO (${ag.tipo}${comAudio ? `, áudio ${audioTipo || 'ainda sem resposta'}` : ''}) ${m.ok && m.body.permalink ? m.body.permalink : ''}`);
      await finalizar(v.arq, id, ag, { estado: 'postado', media_id: pb.body.id, link: m.ok ? m.body.permalink || null : null, hora_real: (m.ok && m.body.timestamp) || iso(), ...(comAudio ? { com_audio: true } : {}), ...(audioTipo ? { audio_tipo: audioTipo } : {}) });
    }

    // ---------- 1b. Reels postados à mão pelo Pedro (música em alta): acha no perfil pela legenda, só para medir e responder TREINO ----------
    if (modoReal) {
      for (const arq of [...estado.arquivos.keys()].filter((x) => /^volume\/amao\/[A-Za-z0-9_-]{1,80}\.json$/.test(x))) {
        let am; try { am = await lerJson(estado.arquivos.get(arq)); } catch { continue; }
        if (String(am.conta) !== slot || !ID_RE.test(String(am.id || '')) || typeof am.legenda !== 'string') continue;
        const achado = await procurarNoPerfil(token, igUser, am.legenda, Date.parse(am.desde || am.marcado_em) - 15 * MIN);
        if (achado) {
          indice.posts[am.id] = { conta: slot, media_id: achado.media_id, em: achado.hora_real || iso(), palavra: am.palavra || '', musica: 'alta' };
          mudancas[`volume/postados/${am.id}.json`] = { id: am.id, conta: slot, tipo: 'reel', estado: 'postado', a_mao: true, ...achado, em: iso() }; mudancas[arq] = null;
          log(`  ${am.id}: postado à mão, achei no perfil.`);
        } else if (agora() - Date.parse(am.marcado_em || 0) > 3 * DIA) { mudancas[arq] = null; log(`  ${am.id}: postado à mão, mas não achei no perfil em 3 dias (a legenda mudou?). Sem métricas.`); }
      }
    }

    // ---------- 2. direct: quem comentou a palavra recebe o link do plano (resposta privada ao comentário) ----------
    const d = c.direct || {};
    if (!parada && d.ligado === true && d.palavra && d.texto && modoReal && !(st.direct_pausa_ate && Date.parse(st.direct_pausa_ate) > agora())) {
      const meus = Object.entries(indice.posts).filter(([, p]) => p.conta === slot && p.media_id && p.palavra && agora() - Date.parse(p.em) < REGRAS.janelaDirect);
      if (meus.length) {
        const arqD = `volume/direct/${slot}.json`; const dd = await abrir(arqD, {}); dd.vistos = dd.vistos || {}; dd.respondidos = dd.respondidos || {}; dd.pessoas = dd.pessoas || {};   // pessoas = quem já recebeu, por Reel: 1 mensagem só
        const hoje = iso().slice(0, 10); if (!dd.hoje || dd.hoje.dia !== hoje) dd.hoje = { dia: hoje, n: 0 };
        const lista = await ig(token, 'GET', `/${igUser}/media?fields=id,comments_count&limit=50`);
        if (!lista.ok) { if (lista.pausa) pausar(lista.pausa, lista.erro); } else {
          const contagem = new Map((lista.body.data || []).map((x) => [String(x.id), Number(x.comments_count) || 0]));
          let mandados = 0; let mudou = false;
          for (const [, p] of meus) {
            const n = contagem.get(String(p.media_id)); if (n == null || n <= (dd.vistos[p.media_id] || 0)) continue;
            const cm = await ig(token, 'GET', `/${p.media_id}/comments?fields=id,text,timestamp,username,from&limit=50`);
            if (!cm.ok) { if (cm.pausa) { pausar(cm.pausa, cm.erro); break; } continue; }
            let completo = true;
            for (const x of cm.body.data || []) {
              if (!x || !x.id || dd.respondidos[x.id] || !pediu(x.text, p.palavra)) continue;
              const nome = String((x.from && x.from.username) || x.username || '').toLowerCase(); const quem = String((x.from && x.from.id) || nome);
              if (quem === String(igUser) || (nome && nome === String(c.usuario || '').toLowerCase())) continue;   // o comentário fixado da própria conta também diz SHAPE
              const chave = `${p.media_id}:${quem || x.id}`; if (dd.pessoas[chave]) continue;   // já recebeu neste Reel
              if (mandados >= REGRAS.directPorRodada || dd.hoje.n >= REGRAS.directPorDia) { completo = false; break; }
              const r = await ig(token, 'POST', `/${igUser}/messages`, { recipient: JSON.stringify({ comment_id: x.id }), message: JSON.stringify({ text: d.texto }) });
              if (!r.ok) {
                log(`  direct: não mandei (${r.erro}).`);
                if (r.bruto && Number(r.bruto.code) === 368) { pausar(r.pausa, r.erro); completo = false; break; }
                if (r.pausa) { st.direct_pausa_ate = new Date(agora() + DIA).toISOString(); st.direct_erro = r.erro; stMudou = true; completo = false; break; }   // limite ou permissão: o direct descansa 24 h (os posts seguem)
                dd.respondidos[x.id] = `erro ${iso()}`; mudou = true; continue;   // essa pessoa não aceita mensagem: não tenta de novo
              }
              dd.respondidos[x.id] = iso(); dd.pessoas[chave] = iso(); dd.hoje.n += 1; mandados += 1; resumo.directs += 1; mudou = true;
              const resp = Array.isArray(d.respostas) ? d.respostas.filter((t) => typeof t === 'string' && t.trim()) : [];
              if (resp.length) await ig(token, 'POST', `/${x.id}/replies`, { message: resp[(dd.hoje.n + mandados) % resp.length] });   // "te mandei no direct"
            }
            if (st.pausa || st.direct_pausa_ate) break;
            if (completo) { dd.vistos[p.media_id] = n; mudou = true; }
          }
          for (const [k, v2] of Object.entries(dd.respondidos)) if (agora() - Date.parse(String(v2).replace(/^erro /, '')) > REGRAS.guardar) { delete dd.respondidos[k]; mudou = true; }
          for (const [k, v2] of Object.entries(dd.pessoas)) if (agora() - Date.parse(v2) > REGRAS.guardar) { delete dd.pessoas[k]; mudou = true; }
          if (mudou) { mudancas[arqD] = dd; st.direct_hoje = dd.hoje; stMudou = true; }
          if (mandados) log(`  direct: ${mandados} plano(s) mandado(s).`);
        }
      }
    }

    // ---------- 3. alcance e visualizações com 24 h e 72 h ----------
    if (!c.parado && !st.pausa && c.insights !== false) {
      let feitos = 0;
      for (const [id, p] of Object.entries(indice.posts)) {
        if (p.conta !== slot || !p.media_id || feitos >= REGRAS.insightsPorRodada) continue;
        const idade = agora() - Date.parse(p.em);
        const qual = !p.h24 && idade >= DIA ? 'h24' : !p.h72 && idade >= 3 * DIA ? 'h72' : null;
        if (!qual) continue;
        let r = await ig(token, 'GET', `/${p.media_id}/insights?metric=reach,views,likes,comments,saved,shares`);
        if (!r.ok && r.bruto && Number(r.bruto.code) === 100) r = await ig(token, 'GET', `/${p.media_id}/insights?metric=reach,likes,comments,saved,shares`);
        if (!r.ok) { if (r.bruto && [10, 200].includes(Number(r.bruto.code))) { st.insights_erro = 'falta a permissão instagram_manage_insights no token'; stMudou = true; break; } p[qual] = 'erro'; continue; }
        const val = (n) => { const it = (r.body.data || []).find((x) => x.name === n); return it && it.values && it.values[0] ? Number(it.values[0].value) : null; };
        const arqM = `volume/metricas/${id}.json`;
        const mt = mudancas[arqM] || await abrir(arqM, { id, media_id: p.media_id });
        mt[qual] = { alcance: val('reach'), views: val('views'), curtidas: val('likes'), comentarios: val('comments'), salvos: val('saved'), compartilhamentos: val('shares'), em: iso() };
        mudancas[arqM] = mt; p[qual] = true; feitos += 1; resumo.metricas += 1;
        if (st.insights_erro) { st.insights_erro = null; stMudou = true; }
      }
    }
    if (stMudou) mudancas[arqConta] = st;
  }

  // índice: só os últimos 8 dias
  for (const [id, p] of Object.entries(indice.posts)) if (agora() - Date.parse(p.em) > REGRAS.guardar) delete indice.posts[id];
  if (JSON.stringify(indice) !== JSON.stringify(await abrir('volume/indice.json', { posts: {} }))) mudancas['volume/indice.json'] = indice;
  const sv = await abrir('volume/status.json', {});
  if (!sv.em || sv.versao !== VERSAO || agora() - Date.parse(sv.em) >= REGRAS.sinalDeVida) mudancas['volume/status.json'] = { em: iso(), versao: VERSAO, modo: modoReal ? 'real' : 'teste', contas: SLOTS.filter((s) => (cfg.contas || {})[s] && tokens[s]) };
  if (Object.keys(mudancas).length) await gravar('estado', mudancas, 'volume: fim da rodada');
  log(`Fim: ${resumo.postados} postado(s), ${resumo.testes} teste(s), ${resumo.atrasados} atrasado(s), ${resumo.falhas} falha(s), ${resumo.pausadas} conta(s) pausada(s), ${resumo.directs} direct(s), ${resumo.metricas} métrica(s).`);
  return resumo;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tokens = { 1: process.env.IG_VOLUME_TOKEN_1 || '', 2: process.env.IG_VOLUME_TOKEN_2 || '' };
  try {
    const r = await rodada({ tokens, ghToken: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPOSITORY, ghApi: process.env.GITHUB_API_URL || undefined, forcarTeste: process.env.FORCAR_TESTE === '1' });
    if (r.falhas || r.pausadas) { console.log('A rodada termina como FALHA (o GitHub manda e-mail).'); process.exit(1); }
  } catch (e) {
    let m = String(e.message || e); for (const t of Object.values(tokens)) if (t) m = m.split(t).join('***');
    console.log(`Erro: ${m}`); process.exit(1);
  }
}
