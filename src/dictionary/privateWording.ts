/**
 * Names and labels of boxes that hold a password, payment detail or sign-in
 * code, in the languages we ship. One list per script and language family, so
 * a gap is easy to spot. Too broad is fine here: it only costs a suggestion.
 */

const ENGLISH = [
  "pin( ?(code|number))?", "otp", "totp", "mfa", "2 ?fa", "one ?time", "verification", "secret", "token", "api ?key",
  "security (code|answer|question|word)", "auth(entication|orisation|orization)? code", "seed phrase",
  "recovery (code|phrase|key)", "private key", "memorable (word|name|date|place|information|info)", "maiden name",
  // Codes to sign in or confirm with. "Source code" and "postcode" are not.
  "(sign ?in|log ?in|access|confirm(ation)?|activation|backup|sms|text|email|invite|unlock|digit) code",
  "(enter|type) (your |the |this )?code", "code (we|you|sent|from)",
  // "Name on card", "Name (as it appears on your card)", but not "Name this card".
  "on (the |your |this )?card", "(credit|debit|payment|bank) ?card", "card ?(number|no|num|holder|code|name|exp\\w*|cvv|cvc)",
  "(account|card)? ?holder ?(name|s)?", "cc ?(num|number|name|exp|csc|cvc|cvv)", "cvv2?", "cvc2?", "csc", "expir(y|ation)",
  "iban", "bic", "swift code", "sort code", "routing number", "account ?(number|no|num|name)", "payment", "billing",
  "ssn", "social security", "national insurance", "tax id", "passport", "licen[cs]e number",
];

// Matched from the start of a word, with any ending.
const STEMS = [
  /* es, pt */ "contrase\\S+a", "clave", "senha", "palavra passe", "tarjeta", "cart[aã]o", "titula(r|ire)", "c[oó]digo (de|da|do|que|enviado)",
  /* fr */ "mot de passe", "sur (la|votre) carte", "carte (bancaire|de cr[eé]dit|de paiement|bleue)", "num[eé]ro de (la )?carte",
  "cryptogramme", "code (de |d['’ ]?)?(v[eé]rification|s[eé]curit[eé]|confirmation|validation|acc[eè]s|re[cç]u)",
  /* it */ "sulla (tua )?carta", "carta di (credito|debito)", "numero (della )?carta", "titolare", "intestatario",
  "codice (di|d['’]|ricevuto|inviato)",
  /* ro */ "parol[aă]", "pe card", "num[aă]rul cardului", "cod(ul)? (de|primit|trimis)",
  /* de */ "auf (der|ihrer|deiner) karte", "karten ?(inhaber|nummer)", "losungswort", "pr[uü]fziffer",
  "\\S*(best[aä]tigungs|sicherheits|zugangs|anmelde|verifizierungs|einmal)\\s?code",
  /* nl */ "op (de |uw |je )?kaart", "kaart ?(nummer|houder)", "(betaal|bank)kaart",
  "(bevestigings|verificatie|beveiligings|toegangs|inlog)\\s?code",
  /* da, sv */ "adgangskod", "engangskod", "eng[aå]ngskod", "p[aå] (dit |ditt )?kort", "kort ?(nummer|holder|indehaver|innehavar)",
  "(betalings|betal|konto|kredit|bank)kort", "(bekr[aæä]ft|verifi[ck]?|s[aä]kerhets|sikkerheds|godkend)\\S*kod",
  /* fi */ "salasan", "korti(n|ss|ll)", "(luotto|maksu|pankki)kort", "(vahvistus|turva|varmistus|kirjautumis)\\s?kood", "tunnusluku", "kertak[aä]ytt",
  /* pl */ "has[lł][oa]", "na (twojej )?karcie", "karty", "jednorazow", "kod (weryf|potw|sms|autor|bezp|dost)",
  /* cs, sk */ "hesl[oa]", "na (vaš[ií] )?(kart[eě]|karte)", "([cč][ií]slo|dr[zž]ite[lľ]) kart", "(platebn|platobn|kreditn)\\S* kart",
  "jednor[aá]zov", "(ov[eě][rř]ovac|potvrzovac|potvrdzovac|bezpe[cč]nostn)\\S* k[oó]d",
  /* hr */ "lozink", "zaporka", "kartic", "kod za", "(potvrdni|sigurnosni|jednokratni) kod",
  /* hu */ "jelsz", "k[aá]rty", "(ellen[oő]rz[oő]|meger[oő]s[ií]t[oő]|biztons[aá]gi|egyszeri) k[oó]d",
  /* tr */ "[sş]ifre", "parola", "kart ([uü]zerinde|numara|sahib|[uü]st[uü])", "kart[iı]n", "kredi kart", "(do[gğ]rulama|onay|g[uü]venlik) kod",
  /* vi */ "m[aậ]t kh?[aẩ]u", "trên thẻ", "(số|chủ) thẻ", "thẻ (tín dụng|ghi nợ|ngân hàng)", "mã (xác|otp|pin|bảo mật|đăng nhập)",
  /* id, ms */ "(kata )?sandi", "kata laluan", "di kartu", "kartu (kredit|debit)", "(nomor|pemegang) kartu", "pada kad",
  "kad (kredit|debit)", "(nombor|pemegang) kad", "kod[e]? (verif|konfirm|keaman|pengesahan|keselamatan|akses)",
  /* tl */ "(sa|ng) (iyong )?card",
];

// Matched anywhere: long enough to be safe, joined into longer words by the
// language or the site, or in a script that does not mark where words start.
const ANYWHERE = [
  "pass ?(word|code|phrase|wd)", "pwd", "passwor[td]", "kennwort", "wachtwoord", "lösenord", "losenord", "kreditkart", "creditcard",
  /* el */ "κωδικ", "στην κάρτα", "(αριθμός|κάτοχος) κάρτας", "(πιστωτικ|χρεωστικ)\\S* κάρτ",
  /* ru, uk, bg */ "парол", "на (ваш\\S+ )?карт", "(номер|владелец|держатель|власник) (на )?карт", "(банковск|кредитн|дебет|платіжн|банківськ)\\S* карт",
  "код (подтв|підтв|потвърж|провер|безоп|безпек|доступ|вериф|из|із|з|за|от)", "(проверочн|защитн|одноразов|еднократ)",
  /* ar */ "كلمة (ال)?(مرور|سر)", "الرقم السري", "على (ال)?بطاق", "بطاق(ة|تك) (ال)?(ائتمان|دفع|مصرف|بنك)", "(رقم|حامل|صاحب) (ال)?بطاق",
  "رمز (ال)?(تحقق|تأكيد|أمان|دخول|مرور)", "رمز التحقق",
  /* hi */ "पासवर्ड", "कार्ड", "ओटीपी", "सत्यापन", "पुष्टिकरण कोड", "सुरक्षा कोड",
  /* bn */ "পাসওয়ার্ড", "কার্ড", "ওটিপি", "যাচাই", "নিশ্চিতকরণ কোড",
  /* ta */ "கடவுச்", "அட்டை", "சரிபார்ப்பு", "உறுதிப்படுத்தல்",
  /* ja */ "パスワード", "暗証番号", "カード(名義|番号|所有|会員|に記載)", "(クレジット|デビット)カード", "(認証|確認|セキュリティ)(コード|番号)", "ワンタイム",
  /* zh */ "密码", "密碼", "口令", "卡号", "卡上", "(信用|银行|借记)卡", "持卡", "(验证|校验|安全|确认|动态)码",
  /* ko */ "비밀번호", "암호", "카드 ?(번호|소유|명의|에|이름)", "(신용|체크)카드", "(인증|확인|보안) ?(번호|코드)",
];

// Avoids lookbehind and \b, which only knows ASCII letters.
const compile = (words: string[], start: string, end: string) =>
  new RegExp(`${start}(${words.join("|").normalize("NFC")})${end}`, "iu");
const PATTERNS = [
  compile(ENGLISH, "(^|[^\\p{L}\\p{M}\\p{N}])", "(?![\\p{L}\\p{N}])"),
  compile(STEMS, "(^|[^\\p{L}\\p{M}\\p{N}])", ""),
  compile(ANYWHERE, "", ""),
];

/** Split cardNumber, card_number and card-number into words. */
export function words(value: string): string {
  return value.normalize("NFC").replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").replace(/[_\-[\].:/\s]+/g, " ").trim();
}

export function isPrivateWording(text: string): boolean {
  const plain = words(text);
  return !!plain && PATTERNS.some(pattern => pattern.test(plain));
}
