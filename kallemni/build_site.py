import base64, sys, os
variant = sys.argv[1] if len(sys.argv) > 1 else 'normal'
room = sys.argv[2] if len(sys.argv) > 2 else ''
html = open('/workspace/kallemni/index.html', encoding='utf-8').read()
if variant == 'private':
    html = html.replace("var DEFAULT_ROOM = '';", "var DEFAULT_ROOM = '%s';" % room)
    html = html.replace("var PRIVATE = false;", "var PRIVATE = true;")
def d(p, mime):
    return "data:%s;base64,%s" % (mime, base64.b64encode(open(p,'rb').read()).decode())
for n in (1, 2, 3):
    html = html.replace("url('bg%d.jpg')" % n, "url('%s')" % d('/workspace/kallemni/site_assets/bg%d.jpg' % n, 'image/jpeg'))
html = html.replace('src="wordmark.png"', 'src="%s"' % d('/workspace/kallemni/site_assets/wordmark.png','image/png'))
html = html.replace("url('Cairo.ttf') format('truetype')", "url('%s') format('woff2')" % d('/workspace/kallemni/site_assets/Cairo-sub.woff2','font/woff2'))
html = html.replace('<div id="debug"></div>', '')
html = html.replace('<link rel="manifest" href="manifest.json">\n', '')
html = html.replace('<link rel="apple-touch-icon" href="icon-180.png">',
                    '<link rel="apple-touch-icon" href="%s">' % d('/workspace/art/icon-180.png','image/png'))
outdir = '/workspace/kallemni/site_%s' % variant
os.makedirs(outdir, exist_ok=True)
open(outdir + '/index.html','w',encoding='utf-8').write(html)
import shutil
shutil.copy('/workspace/kallemni/core.js', outdir + '/core.js')
print(variant, 'html bytes', os.path.getsize(outdir + '/index.html'))
