// Simula arrancadas reais e compara o tempo medido pelo motor com o tempo verdadeiro.
// Rodar: node teste-simulado.mjs
import { Motor } from './motor.js';

function rnd(seed) { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; }

// Perfil de veículo: aceleração (m/s²) cai com a velocidade; trocas de marcha com corte.
function perfil({ aMax, vTop, trocas = [], corte = 0.25 }) {
  const dt = 0.001, pts = [];
  let t = 0, v = 0, x = 0, k = 0, pausa = 0;
  while (v < vTop * 0.97 && t < 60) {
    let a = aMax * (1 - (v / vTop) ** 2);
    if (pausa > 0) { a = -0.3; pausa -= dt; }
    else if (k < trocas.length && v * 3.6 >= trocas[k]) { pausa = corte; k++; }
    v = Math.max(0, v + a * dt); x += v * dt; t += dt;
    pts.push({ t, v: v * 3.6, x });
  }
  return pts;
}

function verdade(p) {
  const r = {};
  const cruza = kmh => p.find(q => q.v >= kmh)?.t;
  for (const [a, b] of [[0, 100], [0, 200], [100, 200], [80, 120]]) {
    const ta = a === 0 ? 0 : cruza(a), tb = cruza(b);
    if (tb) r[`${a}-${b}`] = tb - ta;
  }
  for (const [m, n] of [[201.17, '1/8 milha'], [402.34, '1/4 milha']]) {
    const q = p.find(q => q.x >= m); if (q) r[n] = q.t;
  }
  return r;
}

function rodar(p, { hz, ruido, atraso, acel, semente }) {
  const R = rnd(semente);
  const gauss = () => Math.sqrt(-2 * Math.log(R() + 1e-12)) * Math.cos(2 * Math.PI * R());
  const resultados = {};
  const m = new Motor({ aoResultado: r => { const k = r.tipo === 'faixa' ? `${r.de}-${r.ate}` : r.nome; resultados[k] = r.tempo; } });
  const T0 = 1000 + R() * 1; // largada em instante aleatório entre leituras
  const passo = 1 / hz;
  let t = 990;
  // parado alguns segundos
  for (; t < T0; t += passo) m.amostra({ t, v: Math.abs(gauss() * 0.3), lat: 0, lon: 0 });
  if (acel) m.largadaDetectada(T0 + Math.abs(gauss()) * 0.03);
  const fim = T0 + p[p.length - 1].t;
  let j = 0;
  for (; t < fim; t += passo) {
    const tl = t - T0 - atraso; // velocidade "atrasada" pelo filtro do chip
    while (j < p.length - 1 && p[j].t < tl) j++;
    const v = tl <= 0 ? 0 : p[j].v;
    m.amostra({ t, v: Math.max(0, v + gauss() * ruido), lat: 0, lon: 0 });
  }
  return resultados;
}

const veiculos = {
  'moto 600cc': perfil({ aMax: 9.5, vTop: 75, trocas: [70, 115, 150, 180], corte: 0.12 }),
  'carro 2.0 turbo': perfil({ aMax: 6.5, vTop: 70, trocas: [55, 95, 140, 185], corte: 0.3 }),
  'carro popular': perfil({ aMax: 4, vTop: 50, trocas: [40, 75, 110], corte: 0.45 }),
};
const cenarios = [
  { nome: 'GPS 1 Hz, sem acelerômetro', hz: 1, ruido: 0.4, atraso: 0, acel: false },
  { nome: 'GPS 1 Hz + acelerômetro', hz: 1, ruido: 0.4, atraso: 0, acel: true },
  { nome: 'GPS 5 Hz + acelerômetro', hz: 5, ruido: 0.4, atraso: 0, acel: true },
  { nome: 'GPS 10 Hz + acelerômetro (tipo Dragy)', hz: 10, ruido: 0.3, atraso: 0, acel: true },
];

for (const [nv, p] of Object.entries(veiculos)) {
  const ref = verdade(p);
  console.log(`\n== ${nv} == verdade: ` + Object.entries(ref).map(([k, v]) => `${k} ${v.toFixed(2)}s`).join(' | '));
  for (const c of cenarios) {
    const erros = {};
    for (let s = 1; s <= 200; s++) {
      const r = rodar(p, { ...c, semente: s * 7919 });
      for (const k of Object.keys(ref)) {
        if (r[k] == null) { (erros[k] ??= []).push(NaN); continue; }
        (erros[k] ??= []).push(r[k] - ref[k]);
      }
    }
    const linha = Object.entries(erros).map(([k, e]) => {
      const ok = e.filter(Number.isFinite);
      const media = ok.reduce((a, b) => a + b, 0) / ok.length;
      const p95 = ok.map(Math.abs).sort((a, b) => a - b)[Math.floor(ok.length * 0.95)];
      const falha = e.length - ok.length;
      return `${k}: ${media >= 0 ? '+' : ''}${media.toFixed(2)} (95%≤${p95.toFixed(2)})${falha ? ` falhou ${falha}` : ''}`;
    }).join(' | ');
    console.log(`  ${c.nome.padEnd(40)} ${linha}`);
  }
}
