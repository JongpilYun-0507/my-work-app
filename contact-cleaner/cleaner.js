/* 연락처(.vcf) 정리 로직: 번호 형식 통일 + 안전한 중복 병합.
 * 브라우저(index.html)와 Node(테스트/명령줄) 양쪽에서 같은 코드를 씁니다.
 * 네트워크 요청을 하지 않습니다. 모든 처리는 기기 안에서만 일어납니다.
 *
 * 병합 원칙 (연락처를 잃지 않기 위해 보수적으로):
 *  - 같은 전화번호/이메일 + 이름이 호환될 때만 자동 병합
 *    (이름이 같거나, 한쪽이 비었거나, 한쪽이 다른 쪽을 포함하거나, 순서만 다름)
 *  - 번호만 같고 이름이 다르면 병합하지 않고 '확인 필요'로 분류
 *  - 이름만 같고 번호/이메일이 안 겹치면 병합하지 않고 '확인 필요'로 분류
 *  - 병합할 때 번호·이메일·주소·메모 등 모든 정보를 합침 (삭제 없음)
 */
(function (root) {
  "use strict";

  // ---------- vCard 읽기/쓰기 ----------
  function unfold(t) {
    return t.replace(/\r\n|\r/g, "\n").replace(/\n[ \t]/g, "");
  }

  // 각 줄: {group, name, params[], value}  (아이폰은 "item1.TEL;type=CELL:..." 처럼 그룹을 붙임)
  function parseVcf(text) {
    var cards = [];
    var cur = null;
    var lines = unfold(text).split("\n");
    for (var k = 0; k < lines.length; k++) {
      var line = lines[k];
      if (!line.trim()) continue;
      var up = line.toUpperCase();
      if (up.indexOf("BEGIN:VCARD") === 0) {
        cur = [];
      } else if (up.indexOf("END:VCARD") === 0) {
        if (cur) cards.push(cur);
        cur = null;
      } else if (cur) {
        var i = line.indexOf(":");
        if (i < 0) continue;
        var parts = line.slice(0, i).split(";");
        var full = parts[0];
        var dot = full.indexOf(".");
        cur.push({
          group: dot >= 0 ? full.slice(0, dot) : "",
          name: (dot >= 0 ? full.slice(dot + 1) : full).toUpperCase(),
          params: parts.slice(1),
          value: line.slice(i + 1),
        });
      }
    }
    return cards;
  }

  var enc = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
  function byteLen(ch) {
    return enc ? enc.encode(ch).length : Buffer.byteLength(ch, "utf8");
  }

  function fold(line) {
    var out = [];
    var cur = "";
    var bytes = 0;
    for (var ch of line) {
      var b = byteLen(ch);
      if (bytes + b > 75) {
        out.push(cur);
        cur = " ";
        bytes = 1;
      }
      cur += ch;
      bytes += b;
    }
    out.push(cur);
    return out.join("\r\n");
  }

  var DROP = { VERSION: 1, PRODID: 1, UID: 1, "X-ABUID": 1, REV: 1 };

  function writeVcf(cards) {
    var out = [];
    cards.forEach(function (c) {
      out.push("BEGIN:VCARD", "VERSION:3.0");
      c.forEach(function (p) {
        if (DROP[p.name]) return;
        var head = (p.group ? p.group + "." : "") + [p.name].concat(p.params).join(";");
        out.push(fold(head + ":" + p.value));
      });
      out.push("END:VCARD");
    });
    return out.join("\r\n") + "\r\n";
  }

  // ---------- 번호 정규화 ----------
  function digits(s) {
    return s.replace(/\D/g, "");
  }

  // 비교용 정규 번호. 한국 번호는 +82 로 통일. 번호가 아니면 null.
  function canonPhone(raw) {
    var s = raw.trim();
    var plus = s.charAt(0) === "+" || s.indexOf("00") === 0;
    var d = digits(s);
    if (s.indexOf("00") === 0) d = d.slice(2);
    if (d.length < 7) return null;
    if (plus) {
      if (d.indexOf("82") === 0) return "+82" + d.slice(2).replace(/^0+/, "");
      return "+" + d;
    }
    if (d.charAt(0) === "0") return "+82" + d.slice(1);
    return null; // 지역번호 없는 번호 등은 그대로 두고 비교에서 제외
  }

  // 보기 좋은 형식. 한국 번호만 "+82 10-1234-5678" 식으로, 나머지는 원본 유지.
  function formatPhone(canon, original) {
    if (!canon || canon.indexOf("+82") !== 0) return original.trim();
    var n = canon.slice(3);
    if (n.length >= 9 && n.charAt(0) === "1") return "+82 " + n.slice(0, 2) + "-" + n.slice(2, -4) + "-" + n.slice(-4);
    if (n.charAt(0) === "2" && n.length >= 8) return "+82 2-" + n.slice(1, -4) + "-" + n.slice(-4);
    if (n.length >= 9) return "+82 " + n.slice(0, 2) + "-" + n.slice(2, -4) + "-" + n.slice(-4);
    return original.trim();
  }

  // ---------- 카드 정보 ----------
  function getName(card) {
    var i, p;
    for (i = 0; i < card.length; i++) {
      p = card[i];
      if (p.name === "FN" && p.value.trim()) return p.value.trim();
    }
    for (i = 0; i < card.length; i++) {
      p = card[i];
      if (p.name === "N") {
        var parts = p.value.split(";").filter(function (x) { return x.trim(); });
        if (parts.length > 1) return (parts[1] + " " + parts[0]).trim();
        if (parts.length) return parts[0].trim();
      }
    }
    for (i = 0; i < card.length; i++) {
      p = card[i];
      if (p.name === "ORG" && p.value.trim()) return p.value.replace(/;/g, " ").trim();
    }
    return "";
  }

  function normName(name) {
    return name.replace(/[\s\-_.()·#]/g, "").toLowerCase();
  }

  function sortedChars(s) {
    return Array.from(s).sort().join("");
  }

  function namesCompatible(a, b) {
    var na = normName(a), nb = normName(b);
    if (!na || !nb) return true;
    // 같거나, 한쪽이 다른 쪽을 포함("김민준" / "김민준 부장"), 또는 순서만 다름("민준 김")
    if (na === nb || na.indexOf(nb) >= 0 || nb.indexOf(na) >= 0 || sortedChars(na) === sortedChars(nb)) return true;
    // 순서가 다르고 직함이 붙은 경우("민준 김" / "김민준 부장"): 3글자 이상 이름의 글자가 다른 쪽에 모두 들어 있으면 호환
    var s = na.length <= nb.length ? na : nb;
    var l = na.length <= nb.length ? nb : na;
    return s.length >= 3 && subMultiset(s, l);
  }

  function subMultiset(small, large) {
    var cnt = {};
    Array.from(large).forEach(function (c) { cnt[c] = (cnt[c] || 0) + 1; });
    return Array.from(small).every(function (c) { return cnt[c]-- > 0; });
  }

  function cardKeys(card) {
    var phones = {}, emails = {};
    card.forEach(function (p) {
      if (p.name === "TEL") {
        var c = canonPhone(p.value);
        if (c) phones[c] = 1;
      } else if (p.name === "EMAIL" && p.value.trim()) {
        emails[p.value.trim().toLowerCase()] = 1;
      }
    });
    return { phones: Object.keys(phones), emails: Object.keys(emails) };
  }

  // ---------- 병합 ----------
  function find(parent, x) {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  }

  function richness(card) {
    return card.length + (card.some(function (p) { return p.name === "PHOTO"; }) ? 5 : 0);
  }

  var SINGLE = { N: 1, FN: 1, BDAY: 1, PHOTO: 1 };

  function mergeCards(cards) {
    // 대표 이름: '#'로 시작하지 않고 "이름 직함(회사)" 꼴인 것을 우선, 그 다음 긴 이름
    function score(c) {
      var nm = getName(c);
      return (nm.charAt(0) === "#" ? -1000 : 0) + (/\)$/.test(nm) ? 100 : 0) + nm.length;
    }
    var base = cards.slice().sort(function (a, b) {
      var d = score(b) - score(a);
      return d !== 0 ? d : richness(b) - richness(a);
    })[0];
    var ordered = [base].concat(cards.filter(function (c) { return c !== base; }));
    var out = [];
    var seen = {};
    var singles = {};
    ordered.forEach(function (card, ci) {
      card.forEach(function (p) {
        if (DROP[p.name]) return;
        // 카드끼리 그룹 이름(item1 등)이 충돌하지 않도록 이름 변경
        var q = { group: p.group && ci > 0 ? "m" + ci + p.group : p.group, name: p.name, params: p.params, value: p.value };
        if (SINGLE[p.name]) {
          if (singles[p.name]) return;
          singles[p.name] = 1;
          out.push(q);
          return;
        }
        if (p.name !== "X-ABLABEL") {
          var key = p.name === "TEL" ? "TEL|" + (canonPhone(p.value) || digits(p.value)) : p.name + "|" + p.value.trim().toLowerCase();
          if (seen[key]) return;
          seen[key] = 1;
        }
        out.push(q);
      });
    });
    // 같이 있던 번호/이메일이 중복으로 빠졌다면 남은 라벨(X-ABLabel)도 제거
    var count = {};
    out.forEach(function (p) { if (p.group) count[p.group] = (count[p.group] || 0) + 1; });
    return out.filter(function (p) { return !(p.name === "X-ABLABEL" && p.group && count[p.group] === 1); });
  }

  function normalizePhones(card) {
    return card.map(function (p) {
      if (p.name !== "TEL") return p;
      return { group: p.group, name: p.name, params: p.params, value: formatPhone(canonPhone(p.value), p.value) };
    });
  }

  // ---------- 전체 처리 ----------
  function clean(text) {
    var cards = parseVcf(text);
    var n = cards.length;
    var keys = cards.map(cardKeys);
    var names = cards.map(getName);
    var parent = [];
    for (var i = 0; i < n; i++) parent.push(i);

    var byKey = {};
    keys.forEach(function (k, idx) {
      k.phones.forEach(function (x) { (byKey["p" + x] = byKey["p" + x] || []).push(idx); });
      k.emails.forEach(function (x) { (byKey["e" + x] = byKey["e" + x] || []).push(idx); });
    });

    var pending = [];
    Object.keys(byKey).forEach(function (key) {
      var idxs = byKey[key];
      if (idxs.length < 2) return;
      for (var a = 0; a < idxs.length; a++) {
        for (var b = a + 1; b < idxs.length; b++) {
          var x = idxs[a], y = idxs[b];
          if (namesCompatible(names[x], names[y])) parent[find(parent, x)] = find(parent, y);
          else pending.push([x, y, key.slice(1)]);
        }
      }
    });

    // 그룹 id. 회사 이름만 있는 카드가 서로 다른 두 사람을 이어 붙이는 경우를 막기 위해,
    // 3건 이상 그룹은 가장 긴 이름(기준)과 호환되지 않는 카드를 떼어 냅니다.
    var gid = [];
    for (var j = 0; j < n; j++) gid.push("g" + find(parent, j));
    var groups = {};
    for (j = 0; j < n; j++) (groups[gid[j]] = groups[gid[j]] || []).push(j);
    var review = [];
    Object.keys(groups).forEach(function (g) {
      var members = groups[g];
      if (members.length < 3) return;
      var baseIdx = members.slice().sort(function (a, b) { return normName(names[b]).length - normName(names[a]).length; })[0];
      members.forEach(function (x) {
        if (x !== baseIdx && !namesCompatible(names[x], names[baseIdx])) {
          gid[x] = "d" + x;
          review.push({ reason: "이름이 달라 병합에서 제외", value: "", names: [names[x] || "(이름 없음)", names[baseIdx] || "(이름 없음)"] });
        }
      });
    });
    groups = {};
    for (j = 0; j < n; j++) (groups[gid[j]] = groups[gid[j]] || []).push(j);

    // 번호/이메일 하나를 여러 사람이 공유하면 한 줄로 묶어서 보여줌 (예: 회사 대표번호)
    var shared = {};
    pending.forEach(function (t) {
      if (gid[t[0]] === gid[t[1]]) return; // 다른 경로로 이미 같은 그룹
      var s = shared[t[2]] = shared[t[2]] || {};
      s[t[0]] = 1;
      s[t[1]] = 1;
    });
    Object.keys(shared).forEach(function (val) {
      var uniq = {};
      Object.keys(shared[val]).forEach(function (x) { uniq[names[x] || "(이름 없음)"] = 1; });
      review.push({ reason: "번호/이메일을 여러 이름이 공유", value: val, names: Object.keys(uniq) });
    });

    var result = [];
    var merged = [];
    Object.keys(groups).forEach(function (r) {
      var members = groups[r];
      if (members.length === 1) {
        result.push(normalizePhones(cards[members[0]]));
      } else {
        var m = normalizePhones(mergeCards(members.map(function (x) { return cards[x]; })));
        result.push(m);
        merged.push({ name: getName(m) || "(이름 없음)", count: members.length, from: members.map(function (x) { return names[x] || "(이름 없음)"; }) });
      }
    });

    var byName = {};
    result.forEach(function (c) {
      var nm = normName(getName(c));
      if (nm) (byName[nm] = byName[nm] || []).push(c);
    });
    Object.keys(byName).forEach(function (nm) {
      var g = byName[nm];
      if (g.length > 1) review.push({ reason: "이름만 같고 번호/이메일이 겹치지 않음", value: g.length + "건", names: [getName(g[0])] });
    });

    return {
      vcf: writeVcf(result),
      before: n,
      after: result.length,
      merged: merged,
      review: review,
    };
  }

  var api = { clean: clean, parseVcf: parseVcf, canonPhone: canonPhone, formatPhone: formatPhone };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ContactCleaner = api;
})(typeof self !== "undefined" ? self : this);
