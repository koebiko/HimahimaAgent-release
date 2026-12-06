import argparse
import json
import os
import sys


def configured_thinking(directory):
    override = os.environ.get("TASK_ENGINE_TOKENIZER_ENABLE_THINKING")
    if override in ("0", "1"):
        return override == "1"
    for name in ("tokenizer_config.json", "config.json"):
        try:
            with open(os.path.join(directory, name), encoding="utf-8") as source:
                config = json.load(source)
        except (OSError, ValueError):
            continue
        value = config.get("enable_thinking")
        if isinstance(value, bool):
            return value
    return None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--tokenizer-directory", required=True)
    directory = os.path.abspath(parser.parse_args().tokenizer_directory)

    from transformers import AutoTokenizer
    tokenizer = AutoTokenizer.from_pretrained(directory, local_files_only=True, trust_remote_code=False)
    enable_thinking = configured_thinking(directory)
    tokenizer_id = "huggingface-local:" + directory

    for line in sys.stdin:
        try:
            request = json.loads(line)
            kind = request.get("type")
            if kind == "ready":
                print(json.dumps({"ready": True, "tokenizerId": tokenizer_id}), flush=True)
            elif kind == "count":
                options = {"tokenize": True, "add_generation_prompt": True}
                if enable_thinking is not None:
                    options["enable_thinking"] = enable_thinking
                token_ids = tokenizer.apply_chat_template(request["messages"], **options)
                if hasattr(token_ids, "input_ids"):
                    token_ids = token_ids.input_ids
                print(json.dumps({"count": len(token_ids)}), flush=True)
            elif kind == "truncate":
                tokens = tokenizer.encode(request["value"], add_special_tokens=False)
                text = tokenizer.decode(tokens[:request["length"]], skip_special_tokens=True)
                print(json.dumps({"value": text}), flush=True)
            elif kind == "close":
                print(json.dumps({"closed": True}), flush=True)
                break
            else:
                print(json.dumps({"error": "invalid_request"}), flush=True)
        except Exception as error:
            print(json.dumps({"error": type(error).__name__ + ":" + str(error)[:300]}), flush=True)


if __name__ == "__main__":
    main()
