// Does isAuthZRelated (MiniLM relevance + NLI polarity) work on non-English entitlement terms?
// No database: the classifier caches go to a throw-away in-memory stub, so no row is read or written.
//   npx tsx scripts/debug/multilingualAudit.ts
import { AuthzClassifier, normalizeKey } from '../../src/analysis/authzClassifier';
import type { AuthzClassificationStore } from '../../src/db/AuthzClassificationStore';

const stub = { get: () => undefined, set: () => {}, getPolarity: () => undefined, setPolarity: () => {} } as unknown as AuthzClassificationStore;
const clf = new AuthzClassifier(stub);

type Lang = 'en' | 'it' | 'es' | 'fr' | 'de' | 'pt';
const LANGS: Lang[] = ['en', 'it', 'es', 'fr', 'de', 'pt'];
// sign: +1 restricts when true, -1 grants when true, 0 relevant but no direction
const POS: { concept: string; sign: number; t: Record<Lang, string> }[] = [
  { concept: 'locked', sign: 1, t: { en: 'locked', it: 'bloccato', es: 'bloqueado', fr: 'verrouillé', de: 'gesperrt', pt: 'bloqueado' } },
  { concept: 'unlocked', sign: -1, t: { en: 'unlocked', it: 'sbloccato', es: 'desbloqueado', fr: 'déverrouillé', de: 'entsperrt', pt: 'desbloqueado' } },
  { concept: 'free', sign: -1, t: { en: 'free', it: 'gratuito', es: 'gratis', fr: 'gratuit', de: 'kostenlos', pt: 'gratuito' } },
  { concept: 'paid', sign: 1, t: { en: 'paid', it: 'a pagamento', es: 'de pago', fr: 'payant', de: 'kostenpflichtig', pt: 'pago' } },
  { concept: 'premium only', sign: 1, t: { en: 'premium only', it: 'solo premium', es: 'solo premium', fr: 'premium uniquement', de: 'nur premium', pt: 'somente premium' } },
  { concept: 'available', sign: -1, t: { en: 'available', it: 'disponibile', es: 'disponible', fr: 'disponible', de: 'verfügbar', pt: 'disponível' } },
  { concept: 'subscription', sign: 0, t: { en: 'subscription', it: 'abbonamento', es: 'suscripción', fr: 'abonnement', de: 'abonnement', pt: 'assinatura' } },
  { concept: 'access', sign: 0, t: { en: 'access', it: 'accesso', es: 'acceso', fr: 'accès', de: 'zugang', pt: 'acesso' } },
  { concept: 'is lesson locked', sign: 1, t: { en: 'is lesson locked', it: 'lezione bloccata', es: 'lección bloqueada', fr: 'leçon verrouillée', de: 'lektion gesperrt', pt: 'lição bloqueada' } },
  { concept: 'trial', sign: 0, t: { en: 'trial', it: 'prova gratuita', es: 'prueba gratuita', fr: 'essai gratuit', de: 'testversion', pt: 'teste grátis' } },
];
const NEG: Record<Lang, string[]> = {
  en: ['title', 'duration', 'image', 'description', 'level', 'color', 'progress', 'date', 'author', 'counter'],
  it: ['titolo', 'durata', 'immagine', 'descrizione', 'livello', 'colore', 'progresso', 'data', 'autore', 'contatore'],
  es: ['título', 'duración', 'imagen', 'descripción', 'nivel', 'color', 'progreso', 'fecha', 'autor', 'contador'],
  fr: ['titre', 'durée', 'image', 'description', 'niveau', 'couleur', 'progression', 'date', 'auteur', 'compteur'],
  de: ['titel', 'dauer', 'bild', 'beschreibung', 'stufe', 'farbe', 'fortschritt', 'datum', 'autor', 'zähler'],
  pt: ['título', 'duração', 'imagem', 'descrição', 'nível', 'cor', 'progresso', 'data', 'autor', 'contador'],
};
// A plausible hand-maintained English whitelist (substring match, the usual way such lists are applied).
const WHITELIST = ['lock', 'free', 'paid', 'premium', 'pro', 'plus', 'subscri', 'paywall', 'trial', 'access', 'available', 'entitle', 'tier', 'plan', 'upgrade'];
const wl = (s: string) => WHITELIST.some((w) => s.toLowerCase().includes(w));
const ascii = (s: string) => /^[\x20-\x7e]+$/.test(s);

const rows: string[] = [];
for (const lang of LANGS) {
  let rel = 0, sign = 0, signed = 0, wlHit = 0, fp = 0, wlFp = 0, nonAscii = 0;
  for (const p of POS) {
    const term = p.t[lang];
    const r = await clf.classify(term);
    const pol = await clf.polarity(term);
    if (!ascii(term)) nonAscii++;
    if (r.isAuthZRelevant) rel++;
    if (wl(term)) wlHit++;
    if (p.sign !== 0) {
      signed++;
      if (pol.relevance >= 0.5 && Math.sign(pol.polarity) === p.sign) sign++;
    }
    rows.push(`${lang}\tPOS\t${term}\trel=${r.score.toFixed(3)}${r.isAuthZRelevant ? '*' : ' '}\tpol=${pol.polarity.toFixed(2)} conf=${pol.relevance.toFixed(2)} exp=${p.sign}\twl=${wl(term) ? 'y' : 'n'}`);
  }
  for (const n of NEG[lang]) {
    const r = await clf.classify(n);
    if (r.isAuthZRelevant) fp++;
    if (wl(n)) wlFp++;
    rows.push(`${lang}\tNEG\t${n}\trel=${r.score.toFixed(3)}${r.isAuthZRelevant ? '*' : ' '}`);
  }
  console.log(`${lang}: relevant ${rel}/${POS.length}, sign ok ${sign}/${signed}, whitelist ${wlHit}/${POS.length}, neg FP ${fp}/${NEG[lang].length} (wl FP ${wlFp}), non-ASCII terms ${nonAscii}`);
}
console.log('\n' + rows.join('\n'));
void normalizeKey;
