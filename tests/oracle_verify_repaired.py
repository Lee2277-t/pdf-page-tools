"""用 MuPDF 独立验收 repair 出来的文件：页数、逐页文字、首页像素都要和原始完好件一致。"""
import glob
import os
import sys

import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE = os.path.join(ROOT, "fixtures", "enc_base.pdf")


def snap(doc, pno=0):
    page = doc[pno]
    return page.get_pixmap(dpi=72).samples


def main():
    base = pymupdf.open(BASE)
    base_pages = base.page_count
    base_text = [base[i].get_text().strip() for i in range(base_pages)]
    base_px = snap(base)
    print(f"基准：{os.path.basename(BASE)} {base_pages} 页")

    rows, ok_all = [], True
    # 只认 probe_damaged_ours.cjs 的产物命名，目录里别的手工件不参与验收
    for p in sorted(glob.glob(os.path.join(ROOT, "tests", "repaired", "*_修复.pdf"))):
        name = os.path.basename(p)
        try:
            doc = pymupdf.open(p)
            n = doc.page_count
            texts = [doc[i].get_text().strip() for i in range(n)]
            px = snap(doc)
            same_text = texts == base_text
            same_px = px == base_px
            good = n == base_pages and same_text and same_px
            ok_all = ok_all and good
            rows.append(f"{name}: pages={n}/{base_pages} 文字一致={same_text} 首页像素一致={same_px} 授权={doc.permissions}")
        except Exception as e:  # noqa: BLE001
            ok_all = False
            rows.append(f"{name}: 打开失败 {e}")
    for r in rows:
        print(r)
    print("MuPDF 验收：" + ("全部通过" if ok_all else "有失败"))
    return 0 if ok_all else 1


if __name__ == "__main__":
    sys.exit(main())
