# 生成「有密码的 PDF」测试夹具：用本机 PyMuPDF 独立加密，验证 JS 侧解密是否正确。
# 只用现造的占位内容，不碰任何真实作品。跑法：python tests/make_encrypted.py
import os
import sys

import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'fixtures')
BASE = os.path.join(OUT, 'enc_base.pdf')
PAGES = 6

CASES = [
    # 文件名, 加密方式, 打开密码, 权限密码, 权限位
    ('enc_rc4_128.pdf', pymupdf.PDF_ENCRYPT_RC4_128, 'open123', 'own456', None),
    ('enc_aes_128.pdf', pymupdf.PDF_ENCRYPT_AES_128, 'open123', 'own456', None),
    ('enc_aes_256.pdf', pymupdf.PDF_ENCRYPT_AES_256, 'open123', 'own456', None),
    ('enc_aes_256_cn.pdf', pymupdf.PDF_ENCRYPT_AES_256, '密码123', 'owner456', None),
    # 只有权限密码：打开不用密码，但只能打印
    ('enc_owner_only.pdf', pymupdf.PDF_ENCRYPT_AES_256, '', 'own456',
     pymupdf.PDF_PERM_PRINT | pymupdf.PDF_PERM_ACCESSIBILITY),
]


def make_base():
    """6 页纯文字占位件：每页一行可提取的英文，标题用中文（检验字符串解密）。"""
    doc = pymupdf.open()
    for i in range(PAGES):
        page = doc.new_page(width=420, height=595)
        page.insert_text((60, 90), 'encrypted fixture page %d' % (i + 1), fontsize=15)
        page.insert_text((60, 120), 'placeholder evidence line %d' % (i + 1), fontsize=11)
        page.insert_text((300, 540), str(i + 1), fontsize=10)
    doc.set_metadata({'title': '加密测试底稿', 'author': 'fixture', 'producer': 'PyMuPDF'})
    doc.save(BASE, garbage=4, deflate=True)
    doc.close()
    print('%-22s pages=%d size=%d' % ('enc_base.pdf', PAGES, os.path.getsize(BASE)))


def main():
    make_base()
    for name, alg, user, owner, perms in CASES:
        doc = pymupdf.open(BASE)
        out = os.path.join(OUT, name)
        kw = dict(encryption=alg, user_pw=user, owner_pw=owner)
        if perms is not None:
            kw['permissions'] = perms
        doc.save(out, **kw)
        doc.close()
        # 立刻自检：打不开 / 页数 / 权限位
        d2 = pymupdf.open(out)
        if d2.needs_pass:
            if not d2.authenticate(user):
                sys.exit(name + ' 生成后打不开')
        print('%-22s pages=%d perms=%s size=%d' %
              (name, d2.page_count, d2.permissions, os.path.getsize(out)))
        d2.close()


if __name__ == '__main__':
    main()
