"""Test app of the desktop trial, GTK 3. Every input that it gets goes as a line into a file."""
import json, os, time
import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gdk, Gtk

OUT = open(os.path.join(os.environ['DESK_OUT'], 'gtk.jsonl'), 'a', buffering=1)

def log(event, **more):
    OUT.write(json.dumps({'event': event, 'at': time.time() * 1000, **more}) + '\n')

def paint(widget, context):
    context.set_source_rgb(0, 0.6, 0)
    context.paint()

window = Gtk.Window(title='Trial GTK')
window.set_default_size(500, 420)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
button = Gtk.Button(label='Press me')
button.connect('clicked', lambda *_: log('click'))
entry = Gtk.Entry()
entry.get_accessible().set_name('Your name')
entry.connect('changed', lambda field: log('text', value=field.get_text()))
area = Gtk.DrawingArea()
area.set_size_request(480, 300)
area.add_events(Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.BUTTON_RELEASE_MASK | Gdk.EventMask.POINTER_MOTION_MASK)
area.connect('draw', paint)
area.connect('button-press-event', lambda _, event: log('down', x=event.x, y=event.y))
area.connect('button-release-event', lambda _, event: log('up', x=event.x, y=event.y))
area.connect('motion-notify-event', lambda _, event: log('move', x=event.x, y=event.y))
for part in (button, entry, area):
    box.pack_start(part, False, False, 0)
window.add(box)
window.connect('destroy', Gtk.main_quit)
window.show_all()
window.move(20, 40)
log('ready')
Gtk.main()
