#!/usr/bin/env python3
"""연락처(.vcf) 정리 도구: 번호 형식 통일 + 안전한 중복 병합.

사용법:  python3 clean_contacts.py 입력.vcf 출력폴더

만들어지는 파일 (출력폴더 안):
  cleaned.vcf   정리된 연락처 (이걸 가져오기)
  merged.csv    무엇을 합쳤는지 (합친 원본 -> 결과)
  review.csv    자동 병합하지 않고 사람이 확인해야 할 것
  summary.txt   전후 개수 요약

병합 원칙 (연락처를 잃지 않기 위해 보수적으로):
  - 같은 전화번호/이메일을 가졌고, 이름이 호환될 때만 자동 병합
    (이름이 같거나, 한쪽이 비었거나, 한쪽이 다른 쪽을 포함)
  - 번호만 같고 이름이 다르면 병합하지 않고 review.csv 로 보냄
  - 이름만 같고 번호/이메일이 안 겹치면 병합하지 않고 review.csv 로 보냄
  - 병합 시 번호·이메일·주소·메모 등 모든 정보를 합침 (삭제 없음)
"""
import csv
import re
import sys
from pathlib import Path


# ---------- vCard 읽기/쓰기 ----------
def unfold(text):
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return re.sub(r"\n[ \t]", "", text)


def parse_vcf(text):
    cards = []
    cur = None
    for line in unfold(text).split("\n"):
        if not line.strip():
            continue
        up = line.upper()
        if up.startswith("BEGIN:VCARD"):
            cur = []
        elif up.startswith("END:VCARD"):
            if cur is not None:
                cards.append(cur)
            cur = None
        elif cur is not None and ":" in line:
            head, value = line.split(":", 1)
            parts = head.split(";")
            cur.append((parts[0].upper(), parts[1:], value))
    return cards


def fold(line):
    out = []
    while len(line.encode("utf-8")) > 74:
        cut = 74
        while len(line[:cut].encode("utf-8")) > 74:
            cut -= 1
        out.append(line[:cut])
        line = " " + line[cut:]
    out.append(line)
    return "\r\n".join(out)


def write_vcf(cards):
    out = []
    for c in cards:
        out.append("BEGIN:VCARD")
        out.append("VERSION:3.0")
        for name, params, value in c:
            if name in ("VERSION", "PRODID"):
                continue
            head = ";".join([name] + params)
            out.append(fold(f"{head}:{value}"))
        out.append("END:VCARD")
    return "\r\n".join(out) + "\r\n"


# ---------- 번호 정규화 ----------
def digits(s):
    return re.sub(r"\D", "", s)


def canon_phone(raw):
    """비교용 정규 번호. 한국 번호는 +82 로 통일. 번호가 아니면 None."""
    s = raw.strip()
    plus = s.startswith("+") or s.startswith("00")
    d = digits(s)
    if s.startswith("00"):
        d = d[2:]
    if len(d) < 7:
        return None
    if plus:
        if d.startswith("82"):
            rest = d[2:].lstrip("0") if d[2:3] == "0" else d[2:]
            return "+82" + rest
        return "+" + d
    if d.startswith("0"):
        return "+82" + d[1:]
    return None  # 지역번호 없는 번호 등은 그대로 두고 비교에서 제외


def format_phone(canon, original):
    """보기 좋은 형식. 한국 번호만 +82 10-1234-5678 식으로, 나머지는 원본 유지."""
    if not canon or not canon.startswith("+82"):
        return original.strip()
    n = canon[3:]
    if len(n) >= 9 and n.startswith("1"):  # 휴대폰 10/11 등
        return f"+82 {n[:2]}-{n[2:-4]}-{n[-4:]}"
    if n.startswith("2") and len(n) >= 8:  # 서울
        return f"+82 2-{n[1:-4]}-{n[-4:]}"
    if len(n) >= 9:  # 그 외 지역번호 3자리
        return f"+82 {n[:2]}-{n[2:-4]}-{n[-4:]}"
    return original.strip()


# ---------- 카드 정보 ----------
def get_name(card):
    for n, _, v in card:
        if n == "FN" and v.strip():
            return v.strip()
    for n, _, v in card:
        if n == "N":
            parts = [p for p in v.split(";") if p.strip()]
            if parts:
                return " ".join(reversed(parts[:2])).strip() if len(parts) > 1 else parts[0].strip()
    for n, _, v in card:
        if n == "ORG" and v.strip():
            return v.replace(";", " ").strip()
    return ""


def norm_name(name):
    return re.sub(r"[\s\-_.()·]", "", name).lower()


def names_compatible(a, b):
    na, nb = norm_name(a), norm_name(b)
    if not na or not nb:
        return True
    # 같거나, 한쪽이 다른 쪽을 포함("김민준" / "김민준 부장"), 또는 순서만 다름("민준 김")
    return na == nb or na in nb or nb in na or sorted(na) == sorted(nb)


def card_keys(card):
    phones, emails = set(), set()
    for n, _, v in card:
        if n == "TEL":
            c = canon_phone(v)
            if c:
                phones.add(c)
        elif n == "EMAIL" and v.strip():
            emails.add(v.strip().lower())
    return phones, emails


# ---------- 병합 ----------
class UF:
    def __init__(self, n):
        self.p = list(range(n))

    def find(self, x):
        while self.p[x] != x:
            self.p[x] = self.p[self.p[x]]
            x = self.p[x]
        return x

    def union(self, a, b):
        self.p[self.find(a)] = self.find(b)


def richness(card):
    return len(card) + (5 if any(n == "PHOTO" for n, _, _ in card) else 0)


def merge_cards(cards):
    base = max(cards, key=lambda c: (len(get_name(c)), richness(c)))
    out = []
    seen = set()
    keep_single = {"N", "FN", "BDAY", "PHOTO"}
    singles_done = set()
    ordered = [base] + [c for c in cards if c is not base]
    for card in ordered:
        for name, params, value in card:
            if name in ("VERSION", "PRODID"):
                continue
            if name in keep_single:
                if name in singles_done:
                    continue
                singles_done.add(name)
                out.append((name, params, value))
                continue
            if name == "TEL":
                c = canon_phone(value)
                key = ("TEL", c or digits(value))
            else:
                key = (name, value.strip().lower())
            if key in seen:
                continue
            seen.add(key)
            out.append((name, params, value))
    return out


def normalize_phones(card):
    out = []
    for name, params, value in card:
        if name == "TEL":
            value = format_phone(canon_phone(value), value)
        out.append((name, params, value))
    return out


def main():
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(1)
    src, outdir = Path(sys.argv[1]), Path(sys.argv[2])
    outdir.mkdir(parents=True, exist_ok=True)
    cards = parse_vcf(src.read_text(encoding="utf-8", errors="replace"))
    n = len(cards)
    keys = [card_keys(c) for c in cards]
    names = [get_name(c) for c in cards]

    uf = UF(n)
    review = []
    pending = []
    by_key = {}
    for i, (ph, em) in enumerate(keys):
        for k in [("p", x) for x in ph] + [("e", x) for x in em]:
            by_key.setdefault(k, []).append(i)

    for k, idxs in by_key.items():
        if len(idxs) < 2:
            continue
        for a in range(len(idxs)):
            for b in range(a + 1, len(idxs)):
                i, j = idxs[a], idxs[b]
                if names_compatible(names[i], names[j]):
                    uf.union(i, j)
                else:
                    pending.append((i, j, k[1]))

    # 나중에 다른 경로로 이미 같은 그룹이 된 쌍은 확인 목록에서 제외
    for i, j, val in pending:
        if uf.find(i) != uf.find(j):
            review.append(("번호/이메일은 같지만 이름이 다름", val, names[i], names[j]))

    groups = {}
    for i in range(n):
        groups.setdefault(uf.find(i), []).append(i)

    result, merged_rows = [], []
    for members in groups.values():
        group_cards = [cards[i] for i in members]
        if len(members) == 1:
            result.append(normalize_phones(group_cards[0]))
        else:
            merged = normalize_phones(merge_cards(group_cards))
            result.append(merged)
            merged_rows.append((get_name(merged), len(members), " | ".join(names[i] or "(이름없음)" for i in members)))

    # 이름만 같은 (번호/이메일 안 겹치는) 결과 카드
    name_groups = {}
    for idx, card in enumerate(result):
        nm = norm_name(get_name(card))
        if nm:
            name_groups.setdefault(nm, []).append(card)
    for nm, grp in name_groups.items():
        if len(grp) > 1:
            review.append(("이름만 같고 번호/이메일이 겹치지 않음", f"{len(grp)}건", get_name(grp[0]), ""))

    (outdir / "cleaned.vcf").write_text(write_vcf(result), encoding="utf-8")
    with open(outdir / "merged.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["결과 이름", "합쳐진 개수", "합쳐진 원본 이름들"])
        w.writerows(merged_rows)
    with open(outdir / "review.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["사유", "기준값", "이름1", "이름2"])
        w.writerows(review)
    summary = (
        f"원본 연락처: {n}개\n정리 후: {len(result)}개\n"
        f"합쳐진 그룹: {len(merged_rows)}개 (줄어든 수 {n - len(result)})\n"
        f"사람이 확인할 항목: {len(review)}건 (review.csv)\n"
    )
    (outdir / "summary.txt").write_text(summary, encoding="utf-8")
    print(summary)


if __name__ == "__main__":
    main()
