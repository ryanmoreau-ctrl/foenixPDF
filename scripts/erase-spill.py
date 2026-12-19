#!/usr/bin/env python3
"""Does Erase Content touch anything outside the region it was given?

    cargo build --release --manifest-path src-tauri/Cargo.toml --example erasedump
    scripts/erase-spill.py <out-dir> <file.pdf> <page> <regions> <seed>

Erases `regions` random rectangles from one page, one at a time, renders the
page before and after with pdftoppm, and counts the pixels that changed
*outside* each rectangle (beyond a 2px antialiasing margin). One JSON line per
region; any with spill also get `<out-dir>/<tag>-<i>-spill.png`: the region in
green, what was erased inside it in blue, outside it in red.

A letter whose centre is inside is erased whole, so a red descender or edge
of a letter mostly in the box is expected; anything else red is a bug.
"""
import subprocess, sys, os, random, json
import numpy as np
from PIL import Image
EX = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src-tauri", "target", "release", "examples", "erasedump")
OUT = sys.argv[1]
DPI = 100; S = DPI/72
def box(f, p):
    o = subprocess.run(["pdfinfo","-box","-f",str(p+1),"-l",str(p+1),f],capture_output=True,text=True).stdout
    for l in o.splitlines():
        if "CropBox" in l: return [float(v) for v in l.split()[-4:]]
def render(f, p, tag):
    base = f"{OUT}/{tag}"
    subprocess.run(["pdftoppm","-r",str(DPI),"-f",str(p+1),"-l",str(p+1),"-singlefile","-png",f,base],check=True)
    return np.asarray(Image.open(base+".png").convert("L")).astype(int)
def probe(f, p, regions, tag):
    bx = box(f, p)
    before = render(f, p, f"{tag}-before")
    res = []
    for i,(vx0,vy0,vx1,vy1) in enumerate(regions):
        ux0, ux1 = bx[0]+vx0, bx[0]+vx1
        uy0, uy1 = bx[3]-vy1, bx[3]-vy0
        out = f"{OUT}/{tag}-{i}.pdf"
        subprocess.run([EX,f,str(p),str(ux0),str(uy0),str(ux1),str(uy1),out],check=True)
        after = render(out, 0 if False else p, f"{tag}-after")
        diff = np.abs(before-after) > 40
        h,w = diff.shape
        m = 2  # antialias margin, px
        X0,Y0,X1,Y1 = int(vx0*S)-m, int(vy0*S)-m, int(np.ceil(vx1*S))+m, int(np.ceil(vy1*S))+m
        inside = np.zeros_like(diff); inside[max(0,Y0):Y1, max(0,X0):X1] = True
        spill = diff & ~inside
        n_in = int((diff & inside).sum()); n_out = int(spill.sum())
        r = dict(i=i, region=[round(v,1) for v in (vx0,vy0,vx1,vy1)], erased=n_in, spill=n_out)
        if n_out:
            ys, xs = np.nonzero(spill)
            r["spill_box_pt"] = [round(xs.min()/S,1), round(ys.min()/S,1), round(xs.max()/S,1), round(ys.max()/S,1)]
            # crop picture: before | after with region outlined
            cx0, cy0 = max(0,min(xs.min(),X0)-20), max(0,min(ys.min(),Y0)-20)
            cx1, cy1 = min(w,max(xs.max(),X1)+20), min(h,max(ys.max(),Y1)+20)
            if (cx1-cx0)*(cy1-cy0) < 4e6:
                rgb = np.stack([before]*3,-1).astype(np.uint8)[cy0:cy1,cx0:cx1].copy()
                sp = spill[cy0:cy1,cx0:cx1]; rgb[sp] = [255,0,0]
                ins = (diff & inside)[cy0:cy1,cx0:cx1]; rgb[ins] = [0,160,255]
                # outline region
                ry0,ry1,rx0,rx1 = Y0+m-cy0, Y1-m-cy0, X0+m-cx0, X1-m-cx0
                for yy in (ry0, ry1):
                    if 0<=yy<rgb.shape[0]: rgb[yy, max(0,rx0):max(0,rx1)] = [0,200,0]
                for xx in (rx0, rx1):
                    if 0<=xx<rgb.shape[1]: rgb[max(0,ry0):max(0,ry1), xx] = [0,200,0]
                Image.fromarray(rgb).save(f"{OUT}/{tag}-{i}-spill.png")
        res.append(r)
        os.remove(out)
    return res
if __name__ == "__main__":
    f, p, n, seed = sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])
    bx = box(f,p); W,H = bx[2]-bx[0], bx[3]-bx[1]
    rnd = random.Random(seed); regs=[]
    for _ in range(n):
        w = rnd.uniform(20, 220); h = rnd.uniform(10, 120)
        x = rnd.uniform(0, W-w); y = rnd.uniform(0, H-h); regs.append((x,y,x+w,y+h))
    tag = os.path.basename(f)[:6].replace(" ","_")+f"-p{p}"
    for r in probe(f,p,regs,tag): print(json.dumps(r))
