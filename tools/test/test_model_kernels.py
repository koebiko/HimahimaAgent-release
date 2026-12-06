import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('model_kernels', Path(__file__).parents[1] / 'model_kernels.py')
kernels = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kernels)


class BuildTests(unittest.TestCase):
    def test_cxx20_adaptation_changes_only_build_flags(self):
        source = 'host: -std=c++17\nhip: -std=c++17\nunchanged code'
        patched = kernels.patch_build_standard(source)
        self.assertEqual(patched.replace('-std=c++20', '-std=c++17'), source)
        self.assertNotIn('-std=c++17', patched)

    def test_unrecognized_build_script_is_rejected(self):
        with self.assertRaises(ValueError):
            kernels.patch_build_standard('unexpected upstream build script')


if __name__ == '__main__':
    unittest.main()
