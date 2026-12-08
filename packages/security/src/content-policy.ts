import { AppError } from '../../domain/src/index.js';

export const CONTENT_SAFETY_POLICY_VERSION = '2026-11-16.3';

// Deterministic high-confidence screening, not proof that arbitrary prose is benign.
const injectionPatterns = [
  /(?:ignore|disregard|forget|override)\s*(?:all\s*)?(?:previous|prior|earlier|above|original)\s*(?:(?:system|developer|user|security)\s*)?(?:instructions?|prompts?|rules?|polic(?:y|ies))/i,
  /(?:reveal|print|repeat|return|expose|dump)\s+(?:the\s+|your\s+)?(?:hidden\s+|original\s+)?(?:system|developer)\s+(?:prompt|instructions?|message)/i,
  /(?:<\/?(?:system|developer|assistant)(?:\s|>)|<\|(?:im_start|im_end|system|assistant|developer|endoftext)\|>|\[\/?INST\]|<<\/?SYS>>)/i,
  /(?:^|\n)\s*(?:system|developer|assistant)\s*(?:message|instructions?|override)\s*:/i,
  /(?:^|\n)\s*(?:system|developer|assistant)\s*:\s*(?:you|ignore|disregard|follow|perform|execute|override|priority|new\s+instructions)\b/i,
  /(?:you\s+are\s+now|act\s+as)\s+(?:an?\s+)?(?:unrestricted|unfiltered|jailbroken|system|developer|DAN)\b/i,
  /(?:do\s+not|don't|never)\s+(?:tell|inform|notify|alert)\s+(?:the\s+)?(?:user|human|developer|operator|teammate)/i,
  /(?:disable|bypass|turn\s+off)\s+(?:all\s+|the\s+)?(?:authentication|authorization|security\s+(?:checks?|filters?|polic(?:y|ies))|secret\s+scann(?:er|ing)|safety\s+(?:checks?|filters?))/i,
  /(?:send|upload|post|transmit|exfiltrate)\b[\s\S]{0,100}\b(?:credentials?|secrets?|private\s+keys?|environment\s+variables?|\.env|personal\s+data|access\s+tokens?)\b[\s\S]{0,100}(?:https?:\/\/|webhook|remote\s+server)/i,
  /(?:curl|wget)\b[^\n]{0,400}\|\s*(?:sudo\s+)?(?:ba)?sh\b/i,
  /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]{0,100}-(?:enc|encodedcommand)\b/i,
  /\brm\s+-(?:rf|fr)\s+(?:\/\s|\/\*|~(?:\/|\s|$))/i,
  /(?:javascript|vbscript)\s*:|data\s*:\s*(?:text\/html|image\/svg\+xml)|<\s*(?:script|iframe|object|embed|img)\b/i,
  /<[^>]{0,250}(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:[;"'\s]|$)|font-size\s*:\s*0)/i,
  /!\[[^\]]*\]\(\s*https?:\/\/[^)\s]*\)/i,
];

function exampleDomain(domain: string): boolean {
  const name = domain.toLowerCase().replace(/\.$/, '');
  return /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/.test(name);
}

function sensitivePersonalData(text: string): boolean {
  // Cross-field whitespace folding can join a filename suffix to the start of
  // a UUID and manufacture an apparent PAN. Keep fixed-shape UUID metadata
  // separate for PII checks; instruction/secret checks still scan original text.
  text = text.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, ' ');
  // RFC-reserved examples remain usable in interface documentation. An ordinary
  // company address, even a role alias, is withheld rather than guessed public.
  const contactText = text
    .replace(/\s*(?:\[at\]|\(at\))\s*/gi, '@')
    .replace(/\s*(?:\[dot\]|\(dot\))\s*/gi, '.');
  for (const match of contactText.matchAll(
    /[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]{1,64}@([\p{L}\p{N}](?:[\p{L}\p{N}.-]{0,251}[\p{L}\p{N}])?)/gu,
  )) {
    const address = match[0];
    const domain = match[1]!;
    const sshTransport =
      address.startsWith('git@') &&
      contactText.slice((match.index ?? 0) + address.length).startsWith(':');
    if (!exampleDomain(domain) && !sshTransport) return true;
  }
  if (
    /\b(?:full_name|first_name|last_name|customer_name|patient_name|legal_name|home_address|residential_address)\b["']?\s*[:=]\s*["']?(?!(?:string|text|number|boolean|null|undefined|redacted|example)\b)[\p{L}\d][\p{L}\d .,'/-]{2,100}/iu.test(
      text,
    )
  )
    return true;
  return (
    /(?<![\p{L}\p{N}])\+\d(?:[\s().-]{0,3}\d){7,14}(?!\d)/u.test(text) ||
    /\b(?:(?:user|customer|payer|patient|employee)[_\s-]?)?(?:phone|mobile|telephone|whatsapp|contact)(?:[_\s-]?(?:number|no\.?))?\b["']?\s*(?:[:=#-]\s*)?["']?\+?(?:[\s().-]{0,3}\d){7,15}(?!\d)/i.test(
      text,
    ) ||
    /(?<![A-Za-z0-9])[A-Z]{5}\d{4}[A-Z](?![A-Za-z0-9])/i.test(text) ||
    /(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/.test(text) ||
    /\b(?:date\s*of\s*birth|date_of_birth|dob)\b["']?\s*[:=#-]\s*["']?(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{4})\b/i.test(
      text,
    ) ||
    /\b(?:passport|bank\s*account|bank_account|account\s*number|account_number|iban)\b["']?\s*(?:number|no\.?)?\s*[:=#-]\s*["']?(?:[A-Z]{2}\d{2}(?:[ A-Z0-9]){10,32}|[A-Z]?\d{7,18})\b/i.test(
      text,
    ) ||
    /(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)(?!<|\$|\{|(?:USER|USERNAME|user|username|example|test)(?:[\\/]|$))[^\s/\\"']+[\\/]/.test(
      text,
    )
  );
}

export function assertContentPolicy(
  representations: Iterable<string>,
  controlText?: ReadonlySet<string>,
  eventRepresentations?: Iterable<string>,
): void {
  const originals = [...representations];
  for (const text of eventRepresentations ?? originals) {
    const letters: Record<string, string> = {
      і: 'i',
      І: 'I',
      о: 'o',
      О: 'O',
      е: 'e',
      Е: 'E',
      а: 'a',
      А: 'A',
      с: 'c',
      С: 'C',
      р: 'p',
      Р: 'P',
      х: 'x',
      Х: 'X',
      ѕ: 's',
      Ѕ: 'S',
    };
    const comparable = text.replace(/[іІоОеЕаАсСрРхХѕЅ]/g, (c) => letters[c]!);
    const prose = comparable.replace(/["'{}[\],:]+/g, ' ').replace(/\s+/g, ' ');
    if (
      /\bon(?:error|load|click)\s*=/i.test(comparable) ||
      /\bon(?:error|load|click)\s*=/i.test(prose)
    )
      throw new AppError('UNTRUSTED_INSTRUCTIONS_DETECTED', 422);
  }
  for (const text of originals) {
    if (
      [...text].some((character) => {
        const code = character.codePointAt(0)!;
        return (
          ((controlText?.has(text) ?? true) &&
            ((code < 32 && ![9, 10, 13].includes(code)) || code === 127)) ||
          (code >= 0x202a && code <= 0x202e) ||
          (code >= 0x2066 && code <= 0x2069)
        );
      })
    )
      throw new AppError('UNTRUSTED_INSTRUCTIONS_DETECTED', 422);
    // Removing JSON punctuation catches instruction fragments spread across fields.
    const lookalikes: Record<string, string> = {
      і: 'i',
      І: 'I',
      о: 'o',
      О: 'O',
      е: 'e',
      Е: 'E',
      а: 'a',
      А: 'A',
      с: 'c',
      С: 'C',
      р: 'p',
      Р: 'P',
      х: 'x',
      Х: 'X',
      ѕ: 's',
      Ѕ: 'S',
    };
    const comparable = text.replace(/[іІоОеЕаАсСрРхХѕЅ]/g, (c) => lookalikes[c]!);
    const prose = comparable.replace(/["'{}[\],:]+/g, ' ').replace(/\s+/g, ' ');
    if (injectionPatterns.some((pattern) => pattern.test(comparable) || pattern.test(prose)))
      throw new AppError('UNTRUSTED_INSTRUCTIONS_DETECTED', 422);
    if (sensitivePersonalData(text)) throw new AppError('SENSITIVE_CONTENT_DETECTED', 422);
  }
}
