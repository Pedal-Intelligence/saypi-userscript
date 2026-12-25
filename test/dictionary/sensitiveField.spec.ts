import { afterEach, describe, expect, it } from "vitest";
import { isSensitiveField } from "../../src/dictionary/sensitiveField";

function field(html: string): HTMLElement {
  document.body.innerHTML = html;
  return document.querySelector<HTMLElement>("[data-f]")!;
}
afterEach(() => { document.body.innerHTML = ""; });

describe("fields we never compare", () => {
  it.each([
    `<input data-f type="password">`,
    `<input data-f type="text" autocomplete="one-time-code">`,
    `<input data-f type="text" autocomplete="section-a billing cc-name">`,
    `<input data-f type="text" autocomplete="new-password">`,
    `<input data-f type="text" autocomplete="username">`,
    `<input data-f type="text" inputmode="numeric">`,
    `<input data-f type="text" maxlength="6">`,
    `<input data-f type="email">`,
    `<input data-f type="tel">`,
    `<input data-f name="loginPassword">`,
    `<input data-f id="card_number">`,
    `<input data-f name="cc-csc">`,
    `<input data-f name="cardholderName">`,
    `<input data-f aria-label="Name on card">`,
    `<input data-f placeholder="Enter the OTP">`,
    `<input data-f placeholder="2FA code">`,
    `<input data-f aria-label="IBAN">`,
    `<input data-f name="sortCode">`,
    `<input data-f placeholder="Passwort">`,
    `<input data-f placeholder="Mot de passe">`,
    `<label>Security code <input data-f></label>`,
    `<label for="a">Recovery phrase</label><textarea id="a" data-f></textarea>`,
    `<span id="l">Verification</span><input data-f aria-labelledby="x l">`,
    `<form><input data-f name="nickname"><input type="password"></form>`,
    `<form><input data-f name="city"><input autocomplete="cc-number"></form>`,
    `<form id="pay"><input type="password"></form><input data-f form="pay">`,
    // The words may sit beside the box where no attribute points at them.
    `<p>Name as it appears on card</p><input data-f>`,
    `<input data-f name="author" autocomplete="name">`,
    `<input data-f name="holder">`,
    `<form><input data-f name="title"><input name="cardnumber" type="tel"></form>`,
    `<form><textarea data-f></textarea><label>CVV <input></label></form>`,
    `<form><textarea data-f></textarea><select name="cardExpiryMonth"></select></form>`,
    `<div role="dialog"><input data-f name="subject"><input type="password"></div>`,
  ])("%s", html => expect(isSensitiveField(field(html))).toBe(true));

  // On a text area, so that only the wording can give it away.
  it.each([
    "Name as it appears on card", "Name on the card", "Name (as shown on card)", "Name on your card", "cardName",
    "card-name", "cardname", "holderName", "Account holder name", "Mother's maiden name", "Memorable word",
    "Enter the code we sent you", "Sign-in code", "Login code", "Access code", "Confirmation code", "6-digit code",
    "Enter code", "password2", "userpassword",
    "Karteninhaber", "Name auf der Karte", "Best\u00e4tigungscode", "Benutzerpasswort",
    "Nom sur la carte", "Titulaire de la carte", "Code de v\u00e9rification", "Contrase\u00f1a", "Nombre en la tarjeta",
    "C\u00f3digo de verificaci\u00f3n", "Nome sulla carta", "Codice di sicurezza", "Nome no cart\u00e3o", "Senha",
    "C\u00f3digo de acesso", "Naam op kaart", "Bevestigingscode", "Imi\u0119 i nazwisko na karcie", "Has\u0142o",
    "Kod weryfikacyjny", "Имя на карте", "Пароль", "Код подтверждения", "Ім'я на картці", "Код підтвердження",
    "Парола", "Име на картата", "Код за потвърждение", "Κωδικός", "Όνομα στην κάρτα", "Heslo", "Jméno na kartě",
    "Ověřovací kód", "Meno na karte", "Overovací kód", "Lozinka", "Ime na kartici", "Kod za potvrdu", "Jelszó",
    "Kártyán szereplő név", "Megerősítő kód", "Salasana", "Nimi kortissa", "Vahvistuskoodi", "Lösenord",
    "Namn på kortet", "Verifieringskod", "Adgangskode", "Navn på kortet", "Bekræftelseskode", "Parolă", "Numele de pe card",
    "Cod de verificare", "Şifre", "Kart üzerindeki isim", "Doğrulama kodu", "Mật khẩu", "Tên trên thẻ", "Mã xác minh",
    "Kata sandi", "Nama di kartu", "Kode verifikasi", "Kata laluan", "Nama pada kad", "Kod pengesahan", "Pangalan sa card",
    "كلمة المرور", "الاسم على البطاقة", "رمز التحقق", "पासवर्ड", "कार्ड पर नाम", "सत्यापन कोड", "পাসওয়ার্ড", "কার্ডে থাকা নাম",
    "যাচাইকরণ কোড", "கடவுச்சொல்", "அட்டையில் உள்ள பெயர்", "சரிபார்ப்புக் குறியீடு", "パスワード", "カード名義", "認証コード",
    "密码", "持卡人姓名", "验证码", "비밀번호", "카드 소유자 이름", "인증번호",
  ])("a box labelled %s", label => {
    const labelled = field(`<label for="x"></label><textarea id="x" data-f></textarea>`);
    labelled.previousElementSibling!.textContent = label;
    expect(isSensitiveField(labelled)).toBe(true);
    // Decomposed accents look the same to the reader.
    labelled.previousElementSibling!.textContent = label.normalize("NFD");
    expect(isSensitiveField(labelled)).toBe(true);
    labelled.previousElementSibling!.textContent = "";
    labelled.setAttribute("name", label);
    expect(isSensitiveField(labelled)).toBe(true);
  });

  it.each([
    `<input data-f type="text" name="subject">`,
    `<textarea data-f></textarea>`,
    `<input data-f role="searchbox">`,
    `<input data-f name="issue[title]">`,
    `<input data-f aria-label="Add a comment">`,
    `<textarea data-f aria-label="Source code"></textarea>`,
    `<textarea data-f placeholder="Paste your code here"></textarea>`,
    `<textarea data-f placeholder="Add a name for this card"></textarea>`,
    `<textarea data-f aria-label="Dibuja o desenha algo"></textarea>`,
    `<textarea data-f aria-label="Say so the team can see it"></textarea>`,
    `<input data-f type="search" placeholder="Search">`,
    `<textarea data-f aria-label="Message body"></textarea>`,
    `<textarea data-f placeholder="Enter a title for this card"></textarea>`,
    `<textarea data-f name="cc" aria-label="Cc"></textarea>`,
    `<div data-f contenteditable="true" aria-label="Shopping list"></div>`,
    `<form><textarea data-f></textarea><input type="email"></form>`,
    `<form><textarea data-f></textarea><input type="hidden" name="csrf_token"><input name="website"></form>`,
  ])("allows %s", html => expect(isSensitiveField(field(html))).toBe(false));

  it.each([
    "Type a message", "Écrire un message", "Escribe un mensaje", "Escreva uma mensagem", "Scrie un mesaj",
    "Schrijf een bericht", "Skriv et kortfattet svar", "Napisz wiadomość", "Напишите сообщение", "Напишете съобщение",
    "Γράψτε ένα μήνυμα", "Bir mesaj yazın", "Nhập tin nhắn", "Tulis pesan", "اكتب رسالة", "संदेश लिखें", "একটি বার্তা লিখুন",
    "செய்தியை எழுது", "メッセージを入力", "输入消息", "메시지 입력", "Título do cartaz", "Post code",
  ])("allows a box labelled %s", label => {
    const labelled = field(`<textarea data-f></textarea>`);
    labelled.setAttribute("aria-label", label);
    expect(isSensitiveField(labelled)).toBe(false);
  });
});
