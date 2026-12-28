from html.parser import HTMLParser
import sys


class Mention(HTMLParser):
    def __init__(self, bot):
        super().__init__()
        self.bot = bot
        self.blocked = 0
        self.found = False

    def handle_starttag(self, tag, attributes):
        if tag in {"blockquote", "pre", "code"}:
            self.blocked += 1
        if self.blocked or tag != "span":
            return
        attrs = dict(attributes)
        classes = (attrs.get("class") or "").split()
        if (attrs.get("data-user-id") == self.bot and
                "user-mention" in classes and "silent" not in classes):
            self.found = True

    def handle_endtag(self, tag):
        if tag in {"blockquote", "pre", "code"} and self.blocked:
            self.blocked -= 1


parser = Mention(sys.argv[1])
parser.feed(sys.stdin.buffer.read().decode("utf-8"))
parser.close()
print(int(parser.found))
