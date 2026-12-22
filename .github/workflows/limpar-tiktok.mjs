// Faxineiro das fotos do TikTok no ramo "midia" (GitHub Pages): tira a pasta depois da validade que está no nome dela
// (m/tt-<AAAAMMDDTHHMM em UTC>-<aleatório>/). Serve para quando o Mac está desligado; ligado, a Central tira antes.
// Só mexe em pastas m/tt-...: os vídeos e fotos do Instagram ficam como estão. Só módulos do próprio Node.
import { pathToFileURL } from 'node:url';
const RE = /^m\/tt-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)-[A-Za-z0-9_-]{20,80}\/\d{1,2}\.jpg$/;
export const vencidas = (caminhos, agora) => caminhos.filter((p) => { const m = RE.exec(p); return m && Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00Z`) < agora; });
export async function limpar({ token, repo, api = 'https://api.github.com', agora = Date.now(), log = console.log }) {
  const gh = async (method, p, body) => { const r = await fetch(`${api}/repos/${repo}${p}`, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'limpar-tiktok' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(60000) }); return { ok: r.ok, status: r.status, body: await r.json().catch(() => null) }; };
  const certo = (r, q) => { if (!r.ok) throw new Error(`GitHub: ${q} (${r.status})`); return r.body; };
  for (let t = 0; t < 5; t += 1) {
    const head = certo(await gh('GET', '/git/ref/heads/midia'), 'ramo').object.sha; const tree = certo(await gh('GET', `/git/commits/${head}`), 'commit').tree.sha;
    const fora = vencidas(certo(await gh('GET', `/git/trees/${tree}?recursive=1`), 'arquivos').tree.filter((x) => x.type === 'blob').map((x) => x.path), agora);
    if (!fora.length) { log('Nenhuma foto vencida.'); return 0; }
    const nt = certo(await gh('POST', '/git/trees', { base_tree: tree, tree: fora.map((path) => ({ path, mode: '100644', type: 'blob', sha: null })) }), 'montar');
    const nc = certo(await gh('POST', '/git/commits', { message: `limpar: ${fora.length} foto(s) do TikTok vencidas`, tree: nt.sha, parents: [head] }), 'gravar');
    const up = await gh('PATCH', '/git/refs/heads/midia', { sha: nc.sha, force: false }); if (up.ok) { log(`Tirei ${fora.length} foto(s) vencidas.`); return fora.length; } if (up.status !== 422) certo(up, 'gravar');
  }
  throw new Error('o ramo mudou demais');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) limpar({ token: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPOSITORY }).catch((e) => { console.log(`Erro: ${e.message}`); process.exitCode = 1; });
