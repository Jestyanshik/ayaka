from typing import cast
from bs4 import BeautifulSoup as bs, PageElement, Tag
import requests
import multiprocessing
import os


def main():
    main_url: str = "https://genshin-impact.fandom.com/wiki/Promotional_Code"
    r = requests.get(main_url)
    
    Parser: bs = bs(r.text, 'html.parser')
    tableRows = Parser.select("#mw-content-text > div > table > tbody > tr")
    links: list[str] = []
    code: list[str] = []
    try:
        os.remove("./code.txt")
    except OSError:
        pass
    with open("code.txt", "w") as myfile:
        for tag in tableRows:
            if not tag.findChild("td"):
                continue
            Discovered: str = tag.findAll(recursive=False)[3].text
            link: str = tag.findChild("td").findChild("a").attrs['href']
            if link:
                print(link)
                code = link.split('=')
                myfile.write(code[1] + "+" + Discovered)

if __name__ == "__main__":
    main()