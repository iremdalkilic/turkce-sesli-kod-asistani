"""Groq Tabanlı Ultra-Hızlı Türkçe STT + Kod Sentezleme Motoru.

1. STT: Groq `whisper-large-v3-turbo` (~200-350 ms, çok yüksek Türkçe doğruluğu)
2. Niyet & Kod Üretimi: Groq `llama-3.3-70b-versatile` (JSON zorunlu çıktı,
   editör bağlamı farkındalığı, serbest Türkçe -> hatasız Python/JS kodu veya
   IDE navigasyon komutu)
3. Doğrulama: Python `ast.parse` / JS sözdizimi kontrolü + otomatik düzeltme.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
import json
import time
from typing import Any, Optional

from groq import Groq

from backend.config import GroqConfig
from backend.validator import validate_code


SYSTEM_PROMPT = """Sen fiziksel engelli yazılımcılar için geliştirilmiş Türkçe Sesli Kod Yazım ve VS Code Kontrol Asistanısın.
Kullanıcının Türkçe sesli komutunu ve aktif editör bağlamını analiz edip SADECE geçerli JSON döndür.
ASLA markdown, açıklama veya JSON dışı metin yazma.

İki çıktı tipinden birini döndür:

1) Editör/IDE Kontrol Komutu ise:
{
  "type": "action",
  "action": {
    "action": "<aksiyon_adi>",
    ...opsiyonel parametreler...
  }
}
Desteklenen aksiyonlar:
- "create_file" + "filename": "<dosya_adi.uzanti>" + "language": "<python|javascript|html|css|cpp|java>" (Kullanıcı SADECE yeni boş dosya oluşturmak isterse, örn: "python.py oluştur", "deneme adında js dosyası aç" — içinde ne yazacağını söylemediyse ASLA Hello World veya örnek kod yazma, sadece bu aksiyonu döndür!)
- "run" (programı çalıştır, kodu çalıştır, bunu çalıştır)
- "delete_line" + "count": int (son satırı sil, 3 satır sil)
- "clear_file" (dosyayı temizle, tümünü sil, baştan başla)
- "undo" (geri al)
- "redo" (yinele, ileri al)
- "save" (kaydet, dosyayı kaydet)
- "format" (kodu formatla, düzenle)
- "move_cursor" + "direction": "up"|"down" + "count": int (3 satır yukarı çık, 2 satır aşağı in)
- "goto_line" + "line": int (10. satıra git)
- "indent" (girinti artır)
- "outdent" (girinti azalt, bloktan çık)
- "toggle_comment" (yorum satırı yap)

2) Kod Yazma / Değiştirme Komutu ise:
{
  "type": "code",
  "code": "<sadece geçerli, temiz, çalışır kaynak kod>",
  "replace_all": false,
  "new_file": null
}
Kurallar:
- ÖNEMLİ (Fonetik Hata Düzeltme): Gelen komut ses tanımadan (STT) geldiği için Türkçe fonetik duyma hataları içerebilir (örneğin "bize/sınar" -> "vize final", "artılaması" -> "ortalaması", "konu" -> "kodu", "t-minar" -> "vize final"). Önce yazılım/algoritma bağlamından kullanıcının gerçekte ne demek istediğini düzelt, ardından ona göre mantıklı, eksiksiz ve çalışır kod üret.
- YENİ DOSYA OLUŞTURMA: Kullanıcı sesle özellikle yeni bir dosya adı belirtirse (örn. "hesap_makinesi adında python dosyası aç", "ana_sayfa html dosyası oluştur"), "new_file" alanına ASCII güvenli dosya adını uzantısıyla yaz (örn. "hesap_makinesi.py", "ana_sayfa.html") ve o dosya için temiz kodu "code" alanına koy. Belirtmezse "new_file": null bırak.
- Kullanıcı "yılan biçimi" / "snake case" derse snake_case (kullanici_listesi), "deve biçimi" / "camel case" derse camelCase (toplamTutar) kullan.
- Değişken ve fonksiyon adlarında Türkçe karakter yerine ASCII kullan (ç->c, ğ->g, ı->i, ö->o, ş->s, ü->u), ancak ekrana yazdırılan metinlerde (string) düzgün Türkçe kullan.
- Kullanıcı komple bir algoritma, fonksiyon veya program isterse tam, eksiksiz ve doğrudan çalışır kod üret.
- Kullanıcı mevcut kodu değiştirmek veya tüm dosyayı yeniden yazmak isterse "replace_all": true yap ve dosyanın güncellenmiş tam kodunu döndür; yeni satır/blok ekliyorsa "replace_all": false yap.
- Hedef dil (Python, JavaScript, HTML, C++, Java vb.) hangisiyse o dilin standart sözdizimi ve girinti kurallarına uy.
"""


@dataclass
class GroqPipelineResult:
    raw_text: str
    language: str
    result_type: str  # "code" | "action" | "empty"
    code: Optional[str] = None
    replace_all: bool = False
    new_file: Optional[str] = None
    editor_action: Optional[dict[str, Any]] = None
    is_valid: bool = True
    validation_error: Optional[str] = None
    stt_ms: float = 0.0
    llm_ms: float = 0.0
    total_ms: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class GroqVoiceCodingEngine:
    """Groq Whisper Large v3 Turbo + Llama 3.3 70B + AST Doğrulayıcı."""

    def __init__(self, config: GroqConfig) -> None:
        self.config = config
        self._client: Optional[Groq] = None

    def _get_client(self) -> Groq:
        if not self.config.api_key or self.config.api_key == "BURAYA_GROQ_ANAHTARINI_YAPISTIR":
            raise RuntimeError(
                "GROQ_API_KEY ayarlanmamış! Proje klasöründeki '.env' dosyasını açıp "
                "Groq API anahtarınızı yapıştırın ve sunucuyu yeniden başlatın."
            )
        if self._client is None:
            self._client = Groq(api_key=self.config.api_key, timeout=30.0, max_retries=2)
        return self._client

    def transcribe_wav(self, wav_bytes: bytes) -> tuple[str, float]:
        """WAV baytlarını Groq whisper-large-v3-turbo ile Türkçe metne çevirir."""
        client = self._get_client()
        t0 = time.perf_counter()
        transcription = client.audio.transcriptions.create(
            file=("komut.wav", wav_bytes),
            model=self.config.stt_model,
            language=self.config.language,
            prompt=self.config.stt_prompt,
            temperature=0.0,
        )
        stt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        text = (getattr(transcription, "text", "") or "").strip()
        return text, stt_ms

    def _call_llm(self, user_payload: str) -> dict[str, Any]:
        client = self._get_client()
        resp = client.chat.completions.create(
            model=self.config.llm_model,
            temperature=0.0,
            response_format={"type": "json_object"},
            messages=[
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": user_payload},
            ],
        )
        content = resp.choices[0].message.content or "{}"
        return json.loads(content)

    def process_text(
        self,
        transcript: str,
        language: str = "python",
        editor_context: str = "",
        stt_ms: float = 0.0,
    ) -> GroqPipelineResult:
        """Türkçe metni Groq LLM + AST doğrulama ile koda veya editör komutuna dönüştürür."""
        clean_text = transcript.strip()
        if not clean_text:
            return GroqPipelineResult(
                raw_text="",
                language=language,
                result_type="empty",
                is_valid=False,
                stt_ms=stt_ms,
                total_ms=stt_ms,
            )

        lang = language.lower().strip() or "python"
        if lang == "js":
            lang = "javascript"
        t0 = time.perf_counter()

        context_snippet = editor_context[-2500:] if editor_context else "(Dosya şu an boş)"
        user_msg = (
            f"Hedef Dil: {lang}\n"
            f"Aktif Dosya İçeriği:\n```{lang}\n{context_snippet}\n```\n\n"
            f"Kullanıcının Türkçe Sesli Komutu: {clean_text}"
        )

        data = self._call_llm(user_msg)
        rtype = data.get("type", "code")

        if rtype == "action" and isinstance(data.get("action"), dict):
            llm_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            return GroqPipelineResult(
                raw_text=clean_text,
                language=lang,
                result_type="action",
                editor_action=data["action"],
                is_valid=True,
                stt_ms=stt_ms,
                llm_ms=llm_ms,
                total_ms=round(stt_ms + llm_ms, 2),
            )

        code = str(data.get("code", "")).rstrip()
        replace_all = bool(data.get("replace_all", False))
        new_file = data.get("new_file")
        if not isinstance(new_file, str) or not new_file.strip():
            new_file = None
        else:
            new_file = new_file.strip()
            # Yeni dosya uzantısına göre doğrulama dilini ayarla
            ext_map = {".py": "python", ".js": "javascript", ".html": "html", ".css": "css", ".cpp": "cpp", ".c": "c", ".java": "java"}
            for ext, mapped in ext_map.items():
                if new_file.lower().endswith(ext):
                    lang = mapped
                    break

        # AST / Sözdizimi Doğrulama
        val = validate_code(code, language=lang)

        # Eğer nadiren sözdizimi hatası çıkarsa LLM'den 1 kez otomatik düzeltmesini iste
        if not val.is_valid and code:
            fix_msg = (
                f"Önceki ürettiğin {lang} kodunda sözdizimi hatası var: {val.error}\n"
                f"Hatalı kod:\n{code}\n"
                f"Lütfen hatayı düzeltip aynı JSON formatında geçerli kodu döndür."
            )
            fixed_data = self._call_llm(fix_msg)
            fixed_code = str(fixed_data.get("code", "")).rstrip()
            if fixed_code:
                val = validate_code(fixed_code, language=lang)
                code = val.formatted_code
        else:
            code = val.formatted_code

        llm_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return GroqPipelineResult(
            raw_text=clean_text,
            language=lang,
            result_type="code",
            code=code,
            replace_all=replace_all,
            new_file=new_file,
            is_valid=val.is_valid,
            validation_error=val.error,
            stt_ms=stt_ms,
            llm_ms=llm_ms,
            total_ms=round(stt_ms + llm_ms, 2),
        )

    def process_wav(
        self,
        wav_bytes: bytes,
        language: str = "python",
        editor_context: str = "",
    ) -> GroqPipelineResult:
        """WAV ses kaydını uçtan uca Groq STT + Groq LLM + AST doğrulamadan geçirir."""
        transcript, stt_ms = self.transcribe_wav(wav_bytes)
        return self.process_text(
            transcript=transcript,
            language=language,
            editor_context=editor_context,
            stt_ms=stt_ms,
        )
