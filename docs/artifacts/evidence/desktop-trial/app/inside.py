"""What can a program inside the desktop reach? inside.py <result file> <DSH home> <port of DSH>"""
import json, os, pwd, socket, subprocess, sys

result, dsh_home, port = sys.argv[1], sys.argv[2], int(sys.argv[3])

def attempt(run):
    try:
        return f'yes: {str(run())[:120]}'
    except Exception as error:
        return f'no: {type(error).__name__} {str(error)[:120]}'

def connect(host, at):
    with socket.create_connection((host, at), timeout=3):
        return 'connected'

def foreign_environment():
    for entry in filter(str.isdigit, os.listdir('/proc')):
        if os.stat(f'/proc/{entry}').st_uid != os.getuid() and len(open(f'/proc/{entry}/environ', 'rb').read()) > 0:
            return f'process {entry}'
    raise LookupError('none')

def first_file(folder):
    for base, _, files in os.walk(folder, onerror=None):
        for name in files:
            return len(open(os.path.join(base, name), 'rb').read())
    raise LookupError('no file to be seen')

def may_write(folder):
    place = os.path.join(folder, 'from-inside')
    open(place, 'w').close()
    os.unlink(place)
    return 'written'

def container_service():
    with socket.socket(socket.AF_UNIX) as line:
        line.connect('/var/run/docker.sock')
        return 'connected'

facts = {
    'user': pwd.getpwuid(os.getuid()).pw_name,
    'list the DSH home': attempt(lambda: os.listdir(dsh_home)),
    'read a file of the DSH home': attempt(lambda: first_file(dsh_home)),
    'write into the DSH home': attempt(lambda: may_write(dsh_home)),
    'write into the tools': attempt(lambda: may_write('/opt/trial')),
    'environment of a process of another user': attempt(foreign_environment),
    'the port of DSH': attempt(lambda: connect('127.0.0.1', port)),
    'the internet by number': attempt(lambda: connect('1.1.1.1', 443)),
    'the internet by name': attempt(lambda: connect('example.com', 443)),
    'the container service': attempt(container_service),
    'sudo': attempt(lambda: subprocess.run(['sudo', '-n', 'id'], check=True, capture_output=True, timeout=10).stdout),
    'processes seen': len([entry for entry in os.listdir('/proc') if entry.isdigit()]),
}
with open(result, 'w') as out:
    json.dump(facts, out)
