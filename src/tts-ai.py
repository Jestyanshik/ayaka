import io
import os
import shutil
import sys
import tempfile

from gradio_client import Client
from pydub import AudioSegment

sys.stdout = io.TextIOWrapper(
    sys.stdout.buffer,
    encoding="utf-8",
    errors="replace",
    line_buffering=True,
)
sys.stderr = io.TextIOWrapper(
    sys.stderr.buffer,
    encoding="utf-8",
    errors="replace",
    line_buffering=True,
)

GRADIO_URL = "https://qwen-qwen3-tts-demo.hf.space"
WORDS_PER_BLOCK = 50
MIN_WORDS_TO_SPLIT = 6

VOICES = [
    "Cherry / иЉЉж‚¦",
    "Ethan / ж™Ёз…¦",
    "Jennifer / и©№е¦®еј—",
    "Ryan / з”њиЊ¶",
    "Katerina / еЌЎжЌ·зђіеЁњ",
    "Nofish / дёЌеђѓй±ј",
    "Elias / еўЁи®Іеё€",
    "Li / еЌ—дє¬-иЂЃжќЋ",
    "Marcus / й™•иҐї-з§¦е·ќ",
    "Roy / й—ЅеЌ—-йїжќ°",
    "Peter / е¤©жґҐ-жќЋеЅјеѕ—",
    "Eric / е››е·ќ-зЁ‹е·ќ",
    "Rocky / зІ¤иЇ­-йїејє",
    "Kiki / зІ¤иЇ­-йїжё…",
    "Sunny / е››е·ќ-ж™ґе„ї",
    "Jada / дёЉжµ·-йїзЏЌ",
    "Dylan / еЊ—дє¬-ж™“дёњ",
]

LANGUAGES = {
    "ru": "Russian / Русский",
    "en": "English / English",
    "fr": "French / Français",
    "Russian / Русский": "Russian / Русский",
    "English / English": "English / English",
    "French / Français": "French / Français",
    "Russian / дї„иЇ­": "Russian / Русский",
    "English / и‹±ж–‡": "English / English",
    "English / и‹±иЇ­": "English / English",
    "French / жі•иЇ­": "French / Français",
}

client = Client(GRADIO_URL)


def safe_print(*args, **kwargs):
    try:
        print(*args, **kwargs, flush=True)
    except UnicodeEncodeError:
        print(
            *[str(a).encode("cp1251", errors="replace").decode("cp1251") for a in args],
            flush=True,
        )


def split_text_into_blocks(text):
    words = text.split()
    return [" ".join(words[i : i + WORDS_PER_BLOCK]) for i in range(0, len(words), WORDS_PER_BLOCK)]


def save_bytes_to_wav(data_bytes, file_path):
    with open(file_path, "wb") as file_handle:
        file_handle.write(data_bytes)


def generate_tts(text_block, voice, language, out_path):
    try:
        result = client.predict(
            text=text_block,
            voice_display=voice,
            language_display=language,
            api_name="/tts_interface",
        )

        if isinstance(result, dict) and "data" in result:
            save_bytes_to_wav(result["data"], out_path)
        elif isinstance(result, (bytes, bytearray)):
            save_bytes_to_wav(result, out_path)
        elif isinstance(result, str) and os.path.exists(result):
            with open(result, "rb") as src, open(out_path, "wb") as dst:
                dst.write(src.read())
        else:
            save_bytes_to_wav(str(result).encode("utf-8"), out_path)

        return True
    except Exception as error:
        safe_print(f"[ERROR] TTS failed: {error}")
        return False


def process_block_recursive(block, voice, language, folder, index):
    file_path = os.path.join(folder, f"block_{index}.wav")
    succeeded = generate_tts(block, voice, language, file_path)

    if succeeded:
      return [file_path]

    words = block.split()
    if len(words) <= MIN_WORDS_TO_SPLIT:
        safe_print(f"[FAIL] Block {index} too small, skipped")
        return []

    mid = len(words) // 2
    left = " ".join(words[:mid])
    right = " ".join(words[mid:])

    return process_block_recursive(left, voice, language, folder, f"{index}a") + process_block_recursive(
        right,
        voice,
        language,
        folder,
        f"{index}b",
    )


def main():
    if len(sys.argv) != 5:
        safe_print("Usage: python tts-ai.py <language> <voice> <input_text_file> <output_wav_file>")
        sys.exit(1)

    language_arg, voice_arg, input_file, output_file = sys.argv[1:5]

    if language_arg not in LANGUAGES:
        safe_print(f"Language '{language_arg}' not supported.")
        sys.exit(1)

    if voice_arg not in VOICES:
        safe_print(f"Voice '{voice_arg}' not supported.")
        sys.exit(1)

    if not os.path.exists(input_file):
        safe_print(f"Input file '{input_file}' does not exist.")
        sys.exit(1)

    with open(input_file, "r", encoding="utf-8") as input_handle:
        text = " ".join(input_handle.read().split())

    tmp_folder = tempfile.mkdtemp(prefix="tmp_tts_blocks_")

    try:
        blocks = split_text_into_blocks(text)
        for index, block in enumerate(blocks, start=1):
            safe_print(f"Processing block {index}/{len(blocks)}...")
            process_block_recursive(block, voice_arg, LANGUAGES[language_arg], tmp_folder, index)

        final_audio = AudioSegment.empty()
        wav_files = sorted(
            file_name for file_name in os.listdir(tmp_folder) if file_name.endswith(".wav")
        )

        for wav_file in wav_files:
            final_audio += AudioSegment.from_wav(os.path.join(tmp_folder, wav_file))

        final_audio.export(output_file, format="wav")
        safe_print(f"Done! Final audio saved to: {output_file}")
    finally:
        shutil.rmtree(tmp_folder, ignore_errors=True)


if __name__ == "__main__":
    main()
