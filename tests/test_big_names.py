from whale import big_names


def test_the_list_is_the_sp500_by_symbol_and_by_cik():
    assert 495 <= len(big_names.SP500_SYMBOLS) <= 510
    assert len(big_names.SP500_CIKS) >= 490          # share classes (GOOG/GOOGL) are one company
    for symbol in ("AAPL", "MSFT", "NVDA", "KO", "JBL", "BRK.B", "GOOG", "GOOGL"):
        assert big_names.is_big_name(symbol), symbol
    for symbol in ("CECO", "UTZ", "SUPN", "LOBO", "TMC", "SPCX", None, ""):
        assert not big_names.is_big_name(symbol), symbol


def test_share_class_spellings_and_ciks_match():
    assert big_names.is_big_name("brk/b") and big_names.is_big_name("BRK-B")
    assert big_names.is_big_name(cik="320193")                     # Apple, unpadded
    assert big_names.is_big_name(cik="0001045810")                 # NVIDIA
    assert big_names.is_big_name("NOPE", cik="0000320193")         # an issuer without its symbol
    assert not big_names.is_big_name(cik="0000000001") and not big_names.is_big_name(cik="x")
