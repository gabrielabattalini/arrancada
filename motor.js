// Motor de medição de arrancada só com o GPS do celular.
// Funciona no navegador e no Node (para os testes). Sem dependências.
//
// Como mede:
// - Usa a velocidade Doppler do GPS (coords.speed), bem mais precisa que a
//   diferença entre duas posições. Se o aparelho não mandar, calcula pelas posições.
// - O GPS do celular manda ~1 leitura por segundo; o momento exato em que a
//   velocidade cruza 100, 200 km/h etc. é achado por interpolação (curva entre leituras).
// - A largada é marcada pelo acelerômetro (quando houver), com precisão de
//   milissegundos; sem ele, é estimada voltando a curva de velocidade até zero.
// - Distância (201 m, 402 m) = integral da velocidade no tempo.

export const FAIXAS_PADRAO = [
  [0, 60], [0, 100], [0, 150], [0, 200],
  [60, 100], [80, 120], [100, 150], [100, 200],
];
export const DISTANCIAS_PADRAO = [
  { m: 18.29, nome: '60 pés' },
  { m: 201.17, nome: '1/8 milha' },
  { m: 402.34, nome: '1/4 milha' },
];

const KMH = 3.6;
const PARADO_KMH = 2.5;       // abaixo disso conta como parado
const SAIDA_KMH = 4;          // acima disso, saiu
const HISTERESE_KMH = 3;      // tolerância para considerar que "caiu" abaixo da faixa
const ROLLOUT_M = 0.3048;     // 1 pé (padrão de pista americana, igual ao Dragy)

function distKm(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// Tempo em que a velocidade cruza "alvo" entre as amostras i e i+1 (s[i].v < alvo <= s[i+1].v).
// Usa parábola pelas 3 amostras mais próximas (acompanha a aceleração que cai);
// se a parábola não fizer sentido, volta para reta.
export function cruzamento(s, i, alvo) {
  const a = s[i], b = s[i + 1];
  const linear = a.t + (alvo - a.v) / (b.v - a.v) * (b.t - a.t);
  const c = s[i + 2] ?? s[i - 1];
  if (!c || c.v == null) return linear;
  const p = [a, b, c].sort((x, y) => x.t - y.t);
  const t0 = p[0].t;
  const x = p.map(q => q.t - t0), y = p.map(q => q.v);
  const d = (x[0] - x[1]) * (x[0] - x[2]) * (x[1] - x[2]);
  if (Math.abs(d) < 1e-9) return linear;
  const A = (x[2] * (y[1] - y[0]) + x[1] * (y[0] - y[2]) + x[0] * (y[2] - y[1])) / d;
  const B = (x[2] ** 2 * (y[0] - y[1]) + x[1] ** 2 * (y[2] - y[0]) + x[0] ** 2 * (y[1] - y[2])) / d;
  const C = y[0] - A * x[0] ** 2 - B * x[0];
  const lo = a.t - t0, hi = b.t - t0;
  let raiz = null;
  if (Math.abs(A) < 1e-9) {
    if (Math.abs(B) > 1e-9) raiz = (alvo - C) / B;
  } else {
    const disc = B * B - 4 * A * (C - alvo);
    if (disc >= 0) {
      for (const r of [(-B + Math.sqrt(disc)) / (2 * A), (-B - Math.sqrt(disc)) / (2 * A)]) {
        if (r >= lo - 1e-6 && r <= hi + 1e-6) { raiz = r; break; }
      }
    }
  }
  if (raiz == null || raiz < lo - 1e-6 || raiz > hi + 1e-6) return linear;
  const t = t0 + raiz;
  // Segurança: parábola não pode se afastar demais da reta
  return Math.abs(t - linear) > 0.6 * (b.t - a.t) ? linear : t;
}

export class Motor {
  constructor(opcoes = {}) {
    this.faixas = opcoes.faixas ?? FAIXAS_PADRAO;
    this.distancias = opcoes.distancias ?? DISTANCIAS_PADRAO;
    this.rollout = opcoes.rollout ?? false;
    this.aoResultado = opcoes.aoResultado ?? (() => {});
    this.aoEstado = opcoes.aoEstado ?? (() => {});
    this.reiniciar();
  }

  reiniciar() {
    this.amostras = [];          // {t (s), v (km/h), lat, lon, alt, prec}
    this.estado = 'aguardando';  // aguardando | pronto | correndo
    this.largadaAcel = null;     // tempo (s) da largada vista pelo acelerômetro
    this.corrida = null;
    this.ultimoParado = null;
    this.abertas = new Map();    // faixas em andamento (retomada sem parar)
  }

  // Chamado pelo acelerômetro quando detecta o tranco da largada (tempo em s, relógio do GPS).
  largadaDetectada(t) {
    if (this.estado === 'pronto') this.largadaAcel = t;
  }

  // Uma leitura do GPS. t em segundos (epoch), v em km/h ou null.
  amostra({ t, v, lat, lon, alt = null, prec = null }) {
    const ant = this.amostras[this.amostras.length - 1];
    if (ant && t <= ant.t) return;
    // leitura repetida (o chip reenviou a última posição): não traz informação nova e atrasa os cruzamentos
    if (ant && v != null && v > 0 && v === ant.v && lat === ant.lat && lon === ant.lon) return;
    if (v == null || Number.isNaN(v)) {
      v = ant && lat != null ? distKm(ant, { lat, lon }) / (t - ant.t) * KMH : 0;
    }
    v = Math.max(0, v);
    const s = { t, v, lat, lon, alt, prec };
    this.amostras.push(s);
    if (this.amostras.length > 4000 && this.estado !== 'correndo') {
      this.amostras.splice(0, 1000);
      if (this.ultimoParado != null) this.ultimoParado = Math.max(0, this.ultimoParado - 1000);
    }
    const S = this.amostras, i = S.length - 1;

    // Parado: arma para arrancada
    if (v < PARADO_KMH) {
      if (this.corrida) this._fecharCorrida();
      this.ultimoParado = i;
      if (this.estado !== 'pronto') { this.estado = 'pronto'; this.largadaAcel = null; this.aoEstado('pronto'); }
      return;
    }

    // Saiu do zero: começa corrida de arrancada
    if (this.estado === 'pronto' && v >= SAIDA_KMH) {
      this.corrida = this._novaCorrida(this._tempoLargada(i));
      this.estado = 'correndo';
      this.aoEstado('correndo');
    } else if (this.estado === 'aguardando' && !this.corrida) {
      this.corrida = this._novaCorrida(null); // em movimento: só retomadas
      this.estado = 'correndo';
      this.aoEstado('correndo');
    }

    // O trecho até a 1ª amostra em movimento já foi contado em _novaCorrida
    if (ant && this.corrida && S.length - 2 >= this.corrida.iInicio) this._processarTrecho(S.length - 2);
  }

  _novaCorrida(t0) {
    const c = {
      inicio: t0, parado: t0 != null, resultados: {}, distancia: 0,
      tDist: t0, iInicio: this.amostras.length - 1, vMax: 0, altInicio: null,
    };
    this.abertas.clear();
    if (t0 != null) {
      for (const [a, b] of this.faixas) if (a === 0) this.abertas.set(`${a}-${b}`, t0);
      // distância percorrida desde a largada até a primeira amostra em movimento
      const s1 = this.amostras[this.amostras.length - 1];
      c.distancia = (s1.v / KMH) / 2 * (s1.t - t0);
      c.tDist = s1.t;
      const sAlt = this.amostras[this.ultimoParado ?? 0];
      c.altInicio = sAlt?.alt ?? null;
      if (this.rollout) c.rolloutT = t0 + Math.sqrt(2 * ROLLOUT_M / Math.max(0.5, (s1.v / KMH) / Math.max(0.05, s1.t - t0)));
    }
    return c;
  }

  // Momento da largada: acelerômetro se for coerente; senão, volta a curva até zero.
  _tempoLargada(i) {
    const S = this.amostras;
    const s1 = S[i], s0 = S[i - 1];
    let a = s0 ? (s1.v - s0.v) / (s1.t - s0.t) : 10; // km/h por s
    if (a <= 0) a = 10;
    let tGps = s1.t - s1.v / a;
    if (s0) tGps = Math.max(tGps, s0.t);
    if (this.largadaAcel != null && this.largadaAcel <= s1.t && this.largadaAcel >= (s0 ? s0.t - 0.5 : s1.t - 2)) {
      return this.largadaAcel;
    }
    return tGps;
  }

  _processarTrecho(i) {
    const S = this.amostras, a = S[i], b = S[i + 1], c = this.corrida;
    if (!c) return;
    c.vMax = Math.max(c.vMax, b.v);

    // Refina a largada estimada pelo GPS usando a 2ª amostra em movimento (aceleração melhor)
    if (c.parado && !c.refinada && c.inicio != null && i === c.iInicio && this.largadaAcel == null) {
      const s1 = a, s2 = b, s0 = S[this.ultimoParado];
      const acc = (s2.v - s1.v) / (s2.t - s1.t);
      if (acc > 0) {
        // perto do zero a aceleração é maior que a média: corrige por parábola
        const aIni = Math.max(acc, s1.v / Math.max(0.1, s1.t - (s0?.t ?? s1.t - 1)));
        let t0 = s1.t - s1.v / aIni;
        if (s0) t0 = Math.max(t0, s0.t);
        if (t0 < s1.t) this._mudarInicio(t0);
      }
      c.refinada = true;
    }

    // Distância: área sob a curva de velocidade
    if (c.inicio != null) {
      const antes = c.distancia;
      c.distancia += (a.v + b.v) / 2 / KMH * (b.t - a.t);
      for (const d of this.distancias) {
        const k = `${d.nome}`;
        if (c.resultados[k] || antes >= d.m || c.distancia < d.m) continue;
        // tempo exato em que cruzou a distância (velocidade linear no trecho)
        const va = a.v / KMH, vb = b.v / KMH, dt = b.t - a.t, falta = d.m - antes;
        const acc = (vb - va) / dt;
        let tau = Math.abs(acc) < 1e-6 ? falta / va : (-va + Math.sqrt(va * va + 2 * acc * falta)) / acc;
        if (!Number.isFinite(tau)) tau = dt * falta / (c.distancia - antes);
        const vSaida = (va + acc * tau) * KMH;
        this._registrar(k, { tipo: 'distancia', nome: d.nome, metros: d.m, tempo: a.t + tau - this._zero(), velocidade: vSaida });
      }
    }

    // Faixas de velocidade (0-100, 100-200...): abre quando cruza o início, fecha quando cruza o fim
    for (const [lo, hi] of this.faixas) {
      const k = `${lo}-${hi}`;
      if (lo > 0 && a.v < lo && b.v >= lo) this.abertas.set(k, cruzamento(S, i, lo));
      if (this.abertas.has(k) && b.v < lo - HISTERESE_KMH) { this.abertas.delete(k); continue; }
      if (this.abertas.has(k) && a.v < hi && b.v >= hi) {
        const t1 = cruzamento(S, i, hi);
        const t0 = lo === 0 ? this._zero() : this.abertas.get(k);
        this.abertas.delete(k);
        this._registrar(k, { tipo: 'faixa', nome: `${lo}-${hi} km/h`, de: lo, ate: hi, tempo: t1 - t0, tFim: t1 });
      }
    }
  }

  _zero() {
    const c = this.corrida;
    return this.rollout && c.rolloutT ? c.rolloutT : c.inicio;
  }

  _mudarInicio(t0) {
    const c = this.corrida, delta = c.inicio - t0;
    c.inicio = t0;
    for (const [lo, hi] of this.faixas) if (lo === 0 && this.abertas.has(`${lo}-${hi}`)) this.abertas.set(`${lo}-${hi}`, t0);
    if (c.rolloutT) c.rolloutT -= delta;
    const s1 = this.amostras[c.iInicio];
    c.distancia = (s1.v / KMH) / 2 * (s1.t - t0);
  }

  _registrar(k, r) {
    const c = this.corrida;
    if (c.resultados[k] || !(r.tempo > 0)) return;
    // Qualidade: intervalo médio do GPS e precisão no momento
    const S = this.amostras.slice(-6);
    const hz = S.length > 1 ? (S.length - 1) / (S[S.length - 1].t - S[0].t) : 0;
    const prec = this.amostras[this.amostras.length - 1].prec;
    r.hz = hz; r.precisao = prec; r.largada = this.largadaAcel != null && c.parado ? 'acelerômetro' : (c.parado ? 'gps' : 'em movimento');
    c.resultados[k] = r;
    this.aoResultado(r, c);
  }

  _fecharCorrida() {
    const c = this.corrida;
    this.corrida = null;
    this.abertas.clear();
    if (!c || !Object.keys(c.resultados).length) return null;
    const fim = this.amostras[this.amostras.length - 1];
    // curva velocidade x tempo para o gráfico: [segundos desde a largada, km/h]
    const t0 = c.inicio ?? this.amostras[c.iInicio].t;
    const trecho = this.amostras.slice(c.iInicio);
    let iMax = 0; trecho.forEach((s, i) => { if (s.v > trecho[iMax].v) iMax = i; });
    c.curva = (c.inicio != null ? [[0, 0]] : []).concat(
      trecho.slice(0, iMax + 2).filter(s => s.t - t0 <= 90).map(s => [+(s.t - t0).toFixed(2), +s.v.toFixed(1)]));
    if (c.altInicio != null && fim.alt != null && c.distancia > 50) {
      c.inclinacao = (fim.alt - c.altInicio) / c.distancia * 100;
    }
    this.aoEstado('fim', c);
    return c;
  }

  encerrar() { return this.corrida ? this._fecharCorrida() : null; }
}
