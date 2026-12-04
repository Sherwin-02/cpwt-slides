# Builds tests/fixtures/Church deck.pptx with python-pptx (pip install python-pptx).
# It covers what church decks use: themed title slide, a lyrics slide on a
# picture background, bullets, shapes, a group and a chart (which is skipped).
import sys
from pptx import Presentation
from pptx.util import Inches, Pt, Emu
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
from pptx.enum.shapes import MSO_SHAPE
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE

out, bg = sys.argv[1], sys.argv[2]
prs = Presentation()
prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)

s = prs.slides.add_slide(prs.slide_layouts[0])
s.shapes.title.text = 'Sunday Service'
s.placeholders[1].text = 'ஞாயிறு ஆராதனை · Welcome'

s = prs.slides.add_slide(prs.slide_layouts[6])
s.shapes.add_picture(bg, 0, 0, prs.slide_width, prs.slide_height)
tb = s.shapes.add_textbox(Inches(1), Inches(1.5), Inches(11.333), Inches(4.5))
tf = tb.text_frame
tf.word_wrap = True
tf.vertical_anchor = MSO_ANCHOR.MIDDLE
lines = ['கர்த்தர் என் மேய்ப்பராயிருக்கிறார்', 'The Lord is my shepherd', 'I shall not want']
for i, t in enumerate(lines):
    p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
    p.alignment = PP_ALIGN.CENTER
    r = p.add_run()
    r.text = t
    r.font.size = Pt(48)
    r.font.bold = i == 0
    r.font.color.rgb = RGBColor(0xFF, 0xFF, 0xFF)

s = prs.slides.add_slide(prs.slide_layouts[1])
s.shapes.title.text = 'Announcements'
body = s.placeholders[1].text_frame
body.text = 'Youth night on Friday at 7 pm'
for t, lvl in [('Bring a friend', 1), ('Prayer meeting on Wednesday', 0), ('Christmas carols practice after the service, in the main hall, for everyone who would like to sing', 0)]:
    p = body.add_paragraph(); p.text = t; p.level = lvl

s = prs.slides.add_slide(prs.slide_layouts[5])
s.shapes.title.text = 'Shapes and a chart'
r = s.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Inches(0.7), Inches(2), Inches(3.5), Inches(2))
r.fill.solid(); r.fill.fore_color.rgb = RGBColor(0x75, 0x14, 0x28)
r.text_frame.text = 'Maroon box'
e = s.shapes.add_shape(MSO_SHAPE.OVAL, Inches(4.6), Inches(2), Inches(2.5), Inches(2.5))
e.fill.solid(); e.fill.fore_color.rgb = RGBColor(0xF2, 0xB7, 0x8E)
grp = s.shapes.add_group_shape()
a = grp.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(0.7), Inches(4.8), Inches(1.5), Inches(1.5))
a.fill.solid(); a.fill.fore_color.rgb = RGBColor(0xC2, 0x9A, 0x45)
b = grp.shapes.add_shape(MSO_SHAPE.ISOSCELES_TRIANGLE, Inches(2.4), Inches(4.8), Inches(1.5), Inches(1.5))
b.fill.solid(); b.fill.fore_color.rgb = RGBColor(0xB0, 0x4E, 0x1C)
s.shapes.add_connector(1, Inches(4.6), Inches(5.5), Inches(7), Inches(6.5))
cd = CategoryChartData(); cd.categories = ['A', 'B']; cd.add_series('S', (1, 2))
s.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(8), Inches(2), Inches(4.5), Inches(4), cd)

s = prs.slides.add_slide(prs.slide_layouts[6])
fill = s.background.fill
fill.solid(); fill.fore_color.rgb = RGBColor(0x3A, 0x0B, 0x16)
tb = s.shapes.add_textbox(Inches(1), Inches(3), Inches(11.333), Inches(1.5))
p = tb.text_frame.paragraphs[0]; p.alignment = PP_ALIGN.CENTER
r = p.add_run(); r.text = 'Thank you for joining us'; r.font.size = Pt(54); r.font.color.rgb = RGBColor(0xF8, 0xEF, 0xDD)
prs.save(out)
