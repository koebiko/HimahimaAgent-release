import importlib.util
from pathlib import Path
import unittest
import json
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('latency', Path(__file__).parents[1] / 'model-latency.py')
latency = importlib.util.module_from_spec(spec)
spec.loader.exec_module(latency)


class InputTests(unittest.TestCase):
    def test_replay_preserves_saved_token_ids_and_rejects_inconsistent_counts(self):
        root = Path(__file__).parents[2]
        saved = {'state': 'real state', 'questions': {}, 'messages': [], 'input_ids': [10, 20, 30]}
        artifact = {'inputs': {'model-512-input.json': saved}, 'report': {'results': [
            {'model': 'model', 'target_input_tokens': 512, 'input_tokens': 3}]}}
        with patch.object(Path, 'read_text', return_value=json.dumps(artifact)):
            actual = latency.replay_input({'inputArtifacts': 'prior.json'}, {'id': 'model'}, 512, root)
            self.assertEqual(actual, saved)
        artifact['report']['results'][0]['input_tokens'] = 4
        with patch.object(Path, 'read_text', return_value=json.dumps(artifact)):
            with self.assertRaises(ValueError):
                latency.replay_input({'inputArtifacts': 'prior.json'}, {'id': 'model'}, 512, root)

    def test_chat_template_explicitly_requests_token_ids(self):
        class Tokenizer:
            def apply_chat_template(self, messages, **kwargs):
                self.options = kwargs
                return [1, 2, 3] if kwargs.get('return_dict') is False else {'input_ids': [1, 2, 3], 'attention_mask': [1, 1, 1]}
        tok = Tokenizer()
        ids, messages = latency.encode_causal(tok, 'existing observations')
        self.assertEqual(ids, [1, 2, 3])
        self.assertFalse(tok.options['enable_thinking'])
        self.assertIn('existing observations', messages[0]['content'])

    def test_real_prefix_with_question_included_in_budget(self):
        source = 'observed Minecraft state ' * 1000
        state, actual = latency.fit_excerpt(source, lambda text: len(text) + 80, 512)
        self.assertTrue(source.startswith(state))
        self.assertLessEqual(abs(actual - 512), 4)
        self.assertEqual(actual, len(state) + 80)

    def test_insufficient_data_is_rejected_instead_of_synthetic_padding(self):
        with self.assertRaises(ValueError):
            latency.fit_excerpt('short', len, 512)


if __name__ == '__main__':
    unittest.main()
