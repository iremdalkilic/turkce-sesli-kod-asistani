"""VS Code Eklentisi ile Haberleşen Bas-Konuş (Push-to-Talk) WebSocket Sunucusu.

Protokol (JSON):
  İstemciden gelen:
    {"type": "start_recording"}
    {"type": "stop_recording", "language": "python", "context": "...aktif dosya..."}
    {"type": "text_command", "text": "...", "language": "python", "context": "..."}
    {"type": "ping"}

  Sunucudan giden:
    {"type": "status", "state": "ready"|"recording"|"processing", "stt_model": "...", "llm_model": "..."}
    {"type": "result", "payload": {...GroqPipelineResult...}}
    {"type": "error", "message": "..."}
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Optional

import websockets

from backend.audio.recorder import PushToTalkRecorder
from backend.config import AppConfig
from backend.groq_engine import GroqVoiceCodingEngine

logging.basicConfig(level=logging.INFO, format="[%(asctime)s] %(levelname)s: %(message)s")
logger = logging.getLogger("sesli-kod-groq")


class VoiceCodingServer:
    def __init__(self, config: Optional[AppConfig] = None) -> None:
        self.config = config or AppConfig()
        self.recorder = PushToTalkRecorder(self.config.audio)
        self.engine = GroqVoiceCodingEngine(self.config.groq)
        self.clients: set = set()

    async def broadcast(self, message: dict) -> None:
        if not self.clients:
            return
        data = json.dumps(message, ensure_ascii=False)
        await asyncio.gather(*(ws.send(data) for ws in list(self.clients)), return_exceptions=True)

    def _status_msg(self, state: str) -> dict:
        return {
            "type": "status",
            "state": state,
            "stt_model": self.config.groq.stt_model,
            "llm_model": self.config.groq.llm_model,
        }

    async def handle_client(self, websocket) -> None:
        self.clients.add(websocket)
        logger.info("VS Code bağlandı (%d istemci).", len(self.clients))
        await websocket.send(json.dumps(self._status_msg("ready"), ensure_ascii=False))

        try:
            async for raw_msg in websocket:
                try:
                    msg = json.loads(raw_msg)
                except json.JSONDecodeError:
                    await websocket.send(json.dumps({"type": "error", "message": "Geçersiz JSON"}))
                    continue

                mtype = msg.get("type")

                if mtype == "ping":
                    await websocket.send(json.dumps({"type": "pong"}))

                elif mtype == "start_recording":
                    try:
                        self.recorder.start()
                        logger.info("Bas-Konuş kayıt BAŞLADI (F8)...")
                        await self.broadcast(self._status_msg("recording"))
                    except Exception as exc:
                        logger.exception("Mikrofon başlatma hatası: %s", exc)
                        await websocket.send(json.dumps({"type": "error", "message": str(exc)}, ensure_ascii=False))

                elif mtype == "stop_recording":
                    wav_bytes, duration = self.recorder.stop()
                    if not wav_bytes:
                        logger.info("Kayıt çok kısaydı (%.2f sn), iptal edildi.", duration)
                        await self.broadcast(self._status_msg("ready"))
                        continue

                    logger.info("Kayıt BİTTİ (%.2f sn). Groq işliyor...", duration)
                    await self.broadcast(self._status_msg("processing"))

                    lang = msg.get("language", "python")
                    context = msg.get("context", "")

                    try:
                        result = await asyncio.to_thread(
                            self.engine.process_wav, wav_bytes, lang, context
                        )
                        logger.info(
                            "Groq -> '%s' | Tip=%s | STT=%.0fms, LLM=%.0fms, Toplam=%.0fms",
                            result.raw_text,
                            result.result_type,
                            result.stt_ms,
                            result.llm_ms,
                            result.total_ms,
                        )
                        await self.broadcast({"type": "result", "payload": result.to_dict()})
                    except Exception as exc:
                        logger.exception("Groq işleme hatası: %s", exc)
                        await websocket.send(json.dumps({"type": "error", "message": str(exc)}, ensure_ascii=False))
                    finally:
                        await self.broadcast(self._status_msg("ready"))

                elif mtype == "text_command":
                    text = msg.get("text", "")
                    lang = msg.get("language", "python")
                    context = msg.get("context", "")
                    await self.broadcast(self._status_msg("processing"))
                    try:
                        result = await asyncio.to_thread(
                            self.engine.process_text, text, lang, context
                        )
                        await websocket.send(json.dumps({"type": "result", "payload": result.to_dict()}, ensure_ascii=False))
                    except Exception as exc:
                        await websocket.send(json.dumps({"type": "error", "message": str(exc)}, ensure_ascii=False))
                    finally:
                        await self.broadcast(self._status_msg("ready"))
        finally:
            self.clients.discard(websocket)
            logger.info("VS Code ayrıldı (%d istemci).", len(self.clients))

    async def serve(self) -> None:
        host = self.config.server.host
        port = self.config.server.port
        api_ok = bool(self.config.groq.api_key and self.config.groq.api_key != "BURAYA_GROQ_ANAHTARINI_YAPISTIR")
        logger.info("==========================================================")
        logger.info("Türkçe Sesli Kod Asistanı (Groq Bas-Konuş) — ws://%s:%d", host, port)
        logger.info("STT: %s | LLM: %s", self.config.groq.stt_model, self.config.groq.llm_model)
        if not api_ok:
            logger.warning("UYARI: .env dosyasındaki GROQ_API_KEY henüz ayarlanmamış!")
        else:
            logger.info("GROQ_API_KEY yüklendi. Hazır!")
        logger.info("==========================================================")
        async with websockets.serve(self.handle_client, host, port):
            await asyncio.Future()


def main() -> None:
    server = VoiceCodingServer()
    try:
        asyncio.run(server.serve())
    except KeyboardInterrupt:
        server.recorder.stop()
        logger.info("Sunucu kapatıldı.")


if __name__ == "__main__":
    main()
