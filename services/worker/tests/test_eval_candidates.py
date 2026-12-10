"""scripts/eval_candidates.py: candidate articles for the silver evaluation set.

Feeds and pages are served by an httpx mock transport; nothing touches the network.
"""

import importlib.util
import json
import sys
from datetime import timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest

SCRIPT = Path(__file__).parents[1] / "scripts" / "eval_candidates.py"
_spec = importlib.util.spec_from_file_location("eval_candidates", SCRIPT)
assert _spec and _spec.loader
ec = importlib.util.module_from_spec(_spec)
sys.modules["eval_candidates"] = ec
_spec.loader.exec_module(ec)

LAUNCH_COUNTRIES = {"BE", "DE", "ES", "FR", "IT", "PL", "TR"}

FEED = """<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Örnek</title>
<item><title>Merkez Bankası faizi sabit tuttu</title>
<link>https://news.example/a</link>
<description>&lt;p&gt;Merkez Bankası politika faizini yüzde 40'ta sabit tuttu. Karar
piyasa beklentileriyle uyumlu oldu ve kurul enflasyonun düşüş eğiliminde olduğunu belirtti.
Ekonomistler ilk indirimin bahar aylarında gelebileceğini söyledi.&lt;/p&gt;</description>
<pubDate>Thu, 10 Dec 2026 09:00:00 +0300</pubDate></item>
<item><title>Kısa özet</title><link>https://news.example/b</link>
<description>Tek cümle.</description></item>
<item><title>Kısa özet</title><link>https://news.example/b-dup</link></item>
<item><title>Yasak sayfa</title><link>https://news.example/private/c</link></item>
<item><title>Eski haber</title><link>https://news.example/old</link>
<pubDate>Mon, 06 Jan 2020 09:00:00 +0300</pubDate></item>
</channel></rss>"""

PAGE = """<html><head><title>Kısa özet</title></head><body><article>
<h1>Kısa özet</h1>
<p>Sendikalar asgari ücret için Ankara'da yürüdü. Yürüyüşe binlerce işçi katıldı ve
hükümetten yeni bir ara zam talep etti. Bakanlık talebi değerlendireceğini açıkladı.</p>
<p>İşçi temsilcileri hayat pahalılığının maaşları erittiğini söyledi; işveren örgütleri ise
yeni bir artışın istihdamı olumsuz etkileyeceğini savundu.</p>
</article></body></html>"""


def handler(request: httpx.Request) -> httpx.Response:
    path = request.url.path
    if path == "/robots.txt":
        return httpx.Response(200, text="User-agent: *\nDisallow: /private/\n")
    if path == "/feed.xml":
        return httpx.Response(200, content=FEED.encode())
    if path == "/b":
        return httpx.Response(200, html=PAGE)
    if path == "/broken.xml":
        return httpx.Response(500)
    return httpx.Response(404)


#: Large enough that the fixture's dated items never age out, whenever the test runs.
FOREVER = timedelta(days=365 * 200)


def collector() -> Any:
    return ec.Collector(httpx.Client(transport=httpx.MockTransport(handler)))


OUTLET = ec.Outlet(
    id="ornek",
    name="Örnek",
    country="TR",
    language="tr",
    kind="newspaper",
    feeds=("https://news.example/broken.xml", "https://news.example/feed.xml"),
)


def test_outlet_list_covers_every_launch_country() -> None:
    outlets = ec.load_outlets()
    countries = {o.country for o in outlets}
    assert countries == LAUNCH_COUNTRIES
    for country in LAUNCH_COUNTRIES - {"BE"}:
        assert sum(o.country == country for o in outlets) >= 3, country
    assert all(o.feeds for o in outlets)
    assert {"tr", "de", "fr", "es", "it", "pl", "en"} <= {o.language for o in outlets}


def test_duplicate_outlet_ids_are_refused(tmp_path: Path) -> None:
    entry = {"id": "x", "name": "X", "country": "tr", "language": "tr", "kind": "digital"}
    path = tmp_path / "outlets.yaml"
    path.write_text(json.dumps({"outlets": [entry | {"feeds": ["a"]}, entry | {"feeds": ["b"]}]}))
    with pytest.raises(ValueError, match="duplicate"):
        ec.load_outlets(path)


def test_plain_text_strips_tags_and_entities() -> None:
    assert ec.plain_text("<p>Öğrenciler&nbsp;<b>yürüdü</b></p>\n ") == "Öğrenciler yürüdü"
    assert ec.plain_text(None) == ""


def test_excerpt_keeps_whole_sentences_within_the_limit() -> None:
    lead = "Erste Satz hier. Zweiter Satz ist auch da. Dritter Satz fällt weg."
    assert ec.make_excerpt("Titel", lead, max_words=8) == "Titel\n\nErste Satz hier."
    assert ec.make_excerpt("Titel", lead, max_words=10).endswith("auch da.")


def test_excerpt_drops_a_lead_that_repeats_the_headline() -> None:
    excerpt = ec.make_excerpt("İstanbul'da kar", "İSTANBUL'DA KAR. Okullar tatil edildi.")
    assert excerpt == "İstanbul'da kar\n\nOkullar tatil edildi."


def test_excerpt_cuts_an_overlong_first_sentence() -> None:
    lead = " ".join(["mot"] * 50) + "."
    excerpt = ec.make_excerpt("Titre", lead, max_words=6)
    assert excerpt == "Titre\n\nmot mot mot mot mot …"


def test_collect_uses_feed_summaries_pages_and_robots() -> None:
    rows = collector().collect(OUTLET, per_outlet=10, max_age=FOREVER)
    by_url = {r.url: r for r in rows}
    # The duplicate headline is dropped; the broken feed is skipped.
    assert set(by_url) == {
        "https://news.example/old",
        "https://news.example/a",
        "https://news.example/b",
        "https://news.example/private/c",
    }
    a = by_url["https://news.example/a"]
    assert a.lead_from == "feed"
    assert a.text.startswith("Merkez Bankası faizi sabit tuttu\n\nMerkez Bankası politika")
    assert a.published.startswith("2026-12-10T")
    b = by_url["https://news.example/b"]
    assert b.lead_from == "page"
    assert "Sendikalar asgari ücret için" in b.text
    # robots.txt disallows /private/: no page fetch, the headline alone remains.
    c = by_url["https://news.example/private/c"]
    assert (c.lead_from, c.text) == ("feed", "Yasak sayfa")
    assert a.id == ec.candidate_id("ornek", a.url) and a.id.startswith("ornek-")


def test_collect_stops_at_per_outlet() -> None:
    assert len(collector().collect(OUTLET, per_outlet=1, max_age=FOREVER)) == 1


def test_collect_skips_stale_items() -> None:
    rows = collector().collect(OUTLET, per_outlet=10, max_age=timedelta(days=365))
    assert "https://news.example/old" not in {r.url for r in rows}


def test_interleave_takes_feeds_in_turn() -> None:
    def item(n: str) -> Any:
        return ec.RawItem("s", n, n, n, None, "tr", "TR", ec.datetime.now(ec.UTC))

    a, b, c = item("a"), item("b"), item("c")
    assert ec.interleave([[a, c], [b]]) == [a, b, c]
