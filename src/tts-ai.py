import os
import sys
import shutil
import io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace', line_buffering=True)
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace', line_buffering=True)

from gradio_client import Client
from pydub import AudioSegment

GRADIO_URL = "https://qwen-qwen3-tts-demo.hf.space"
WORDS_PER_BLOCK = 50
MIN_WORDS_TO_SPLIT = 6

VOICES = [
    "Cherry / 芊悦", "Ethan / 晨煦", "Jennifer / 詹妮弗", "Ryan / 甜茶", "Katerina / 卡捷琳娜",
    "Nofish / 不吃鱼", "Elias / 墨讲师", "Li / 南京-老李", "Marcus / 陕西-秦川", "Roy / 闽南-阿杰",
    "Peter / 天津-李彼得", "Eric / 四川-程川", "Rocky / 粤语-阿强", "Kiki / 粤语-阿清", "Sunny / 四川-晴儿",
    "Jada / 上海-阿珍", "Dylan / 北京-晓东"
]

LANGUAGES = {
    "Russian / 俄语": "Russian / 俄语",
    "English / 英文": "English / 英文",
    "French / 法语": "French / 法语"
}

client = Client(GRADIO_URL)

def safe_print(*args, **kwargs):
    try:
        print(*args, **kwargs, flush=True)
    except UnicodeEncodeError:
        print(*[str(a).encode('cp1251', errors='replace').decode('cp1251') for a in args], flush=True)

def split_text_into_blocks(text):
    words = text.split()
    return [" ".join(words[i:i + WORDS_PER_BLOCK]) for i in range(0, len(words), WORDS_PER_BLOCK)]

def save_bytes_to_wav(data_bytes, path):
    with open(path, "wb") as f:
        f.write(data_bytes)

def generate_tts(text_block, voice, language, out_path):
    try:
        res = client.predict(
            text=text_block,
            voice_display=voice,
            language_display=language,
            api_name="/tts_interface"
        )
        if isinstance(res, dict) and "data" in res:
            save_bytes_to_wav(res["data"], out_path)
        elif isinstance(res, (bytes, bytearray)):
            save_bytes_to_wav(res, out_path)
        elif isinstance(res, str) and os.path.exists(res):
            with open(res, "rb") as src, open(out_path, "wb") as dst:
                dst.write(src.read())
        else:
            save_bytes_to_wav(str(res).encode("utf-8"), out_path)
        return True
    except Exception as e:
        safe_print(f"[ERROR] TTS failed: {e}")
        return False

def process_block_recursive(block, voice, language, folder, index):
    path = os.path.join(folder, f"block_{index}.wav")
    ok = generate_tts(block, voice, language, path)
    if ok:
        return [path]
    else:
        words = block.split()
        if len(words) <= MIN_WORDS_TO_SPLIT:
            safe_print(f"[FAIL] Block {index} too small, skipped")
            return []
        mid = len(words) // 2
        left = " ".join(words[:mid])
        right = " ".join(words[mid:])
        return process_block_recursive(left, voice, language, folder, f"{index}a") + \
               process_block_recursive(right, voice, language, folder, f"{index}b")

def main():
    if len(sys.argv) != 5:
        safe_print("Usage: python tts-ai.py <language> <voice> <input_text_file> <output_wav_file>")
        sys.exit(1)

    language_arg, voice_arg, input_file, output_file = sys.argv[1:5]

    if language_arg not in LANGUAGES:
        safe_print(f"Language '{language_arg}' not supported.")
        sys.exit(1)
    language = LANGUAGES[language_arg]

    if voice_arg not in VOICES:
        safe_print(f"Voice '{voice_arg}' not supported.")
        sys.exit(1)
    voice = voice_arg

    if not os.path.exists(input_file):
        safe_print(f"Input file '{input_file}' does not exist.")
        sys.exit(1)

    with open(input_file, "r", encoding="utf-8") as f:
        text = " ".join(f.read().split())

    tmp_folder = os.path.join("tmp_tts_blocks")
    if os.path.exists(tmp_folder):
        shutil.rmtree(tmp_folder)
    os.makedirs(tmp_folder, exist_ok=True)

    blocks = split_text_into_blocks(text)
    all_files = []
    for idx, block in enumerate(blocks, start=1):
        safe_print(f"Processing block {idx}/{len(blocks)}...")
        files = process_block_recursive(block, voice, language, tmp_folder, idx)
        all_files.extend(files)

    final_audio = AudioSegment.empty()
    for wf in sorted([f for f in os.listdir(tmp_folder) if f.endswith(".wav")]):
        final_audio += AudioSegment.from_wav(os.path.join(tmp_folder, wf))

    final_audio.export(output_file, format="wav")
    safe_print(f"Done! Final audio saved to: {output_file}")

    shutil.rmtree(tmp_folder)

if __name__ == "__main__":
    main()
