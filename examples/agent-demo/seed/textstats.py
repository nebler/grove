"""Small text statistics. Two functions are left to implement."""


def top_words(text: str, n: int) -> list[tuple[str, int]]:
    """The n most frequent words in text, as (word, count), most frequent first.

    Words are case-insensitive runs of letters, digits and apostrophes inside a word
    ("don't" is one word, a quote around a word is not part of it). Ties are broken
    alphabetically. n <= 0 gives [].
    """
    raise NotImplementedError


def reading_time(text: str, wpm: int = 200) -> str:
    """How long text takes to read at wpm words per minute, as "N min" (rounded up,
    at least "1 min" for non-empty text) or "0 min" for text with no words.
    wpm must be positive, else ValueError.
    """
    raise NotImplementedError
