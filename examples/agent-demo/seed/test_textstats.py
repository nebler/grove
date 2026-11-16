import unittest

from textstats import reading_time, top_words


class TopWords(unittest.TestCase):
    def test_counts_and_order(self):
        self.assertEqual(top_words("b a b c a b", 2), [("b", 3), ("a", 2)])

    def test_case_insensitive(self):
        self.assertEqual(top_words("The the THE cat", 1), [("the", 3)])

    def test_punctuation(self):
        self.assertEqual(top_words("Hello, world! Hello... world? 'hello'", 2), [("hello", 3), ("world", 2)])

    def test_apostrophes_inside_words(self):
        self.assertEqual(top_words("don't stop, don't", 1), [("don't", 2)])

    def test_ties_alphabetical(self):
        self.assertEqual(top_words("pear apple fig", 3), [("apple", 1), ("fig", 1), ("pear", 1)])

    def test_n_zero_and_empty(self):
        self.assertEqual(top_words("a b", 0), [])
        self.assertEqual(top_words("", 3), [])

    def test_digits(self):
        self.assertEqual(top_words("route 66 and 66", 1), [("66", 2)])


class ReadingTime(unittest.TestCase):
    def test_rounds_up(self):
        self.assertEqual(reading_time("w " * 201), "2 min")

    def test_exact(self):
        self.assertEqual(reading_time("w " * 400), "2 min")

    def test_short_text_is_one_minute(self):
        self.assertEqual(reading_time("hi"), "1 min")

    def test_empty(self):
        self.assertEqual(reading_time("  ...  "), "0 min")

    def test_custom_wpm(self):
        self.assertEqual(reading_time("w " * 100, wpm=50), "2 min")

    def test_bad_wpm(self):
        with self.assertRaises(ValueError):
            reading_time("hi", wpm=0)


if __name__ == "__main__":
    unittest.main()
