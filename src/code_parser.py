from typing import cast
from bs4 import BeautifulSoup as bs, PageElement, Tag
import requests
import multiprocessing
import os


def main():
        
    # try:
    #     main_url: str = "https://genshin-impact.fandom.com/wiki/Promotional_Code"
    #     r = requests.get(main_url)
    #     Parser: bs = bs(r.text, 'html.parser')
    #     tableRows = Parser.select("#mw-content-text > div > table > tbody > tr")
    #     links: list[str] = []
    #     code: list[str] = []
    #     try:
    #         os.remove("./codeGI0.txt")
    #     except OSError:
    #         pass
    #     with open("codeGI0.txt", "w") as myfile:
    #         for tag in tableRows:
    #             if not tag.findChild("td"):
    #                 continue
    #             Discovered: str = tag.findAll(recursive=False)[3].text
    #             link: str = tag.findChild("td").findChild("a").attrs['href']
    #             if link:
    #                 print(link)
    #                 code = link.split('=')
    #                 myfile.write(code[1] + "+" + Discovered)
    # except:
    #     print('ошибка')
    #     pass


    # try:
    #     main_url: str = "https://www.online-station.net/mobile-game/659405/"
    #     r = requests.get(main_url)
    #     Parser: bs = bs(r.text, 'html.parser')
    #     tableRows = Parser.select("body > main > section > div > div.elementor-column.elementor-col-50.elementor-top-column.elementor-element.elementor-element-26d3e64d.content_layout_main > div > div.elementor-element.elementor-element-46037a6a.elementor-widget.elementor-widget-theme-post-content > div > figure.wp-block-table > table > tbody > tr")
    #     links: list[str] = []
    #     code: list[str] = []
    #     # print(tableRows)
    #     try:
    #         os.remove("./codeGI1.txt")
    #     except OSError:
  
    #         pass
    #     with open("codeGI1.txt", "w", encoding="utf8") as myfile:
    #         for tag in tableRows:
    #             if not tag.findChild("td"):
    #                 continue
    #             Discovered: str = tag.findAll(recursive=False)[1].text
    #             link: str = tag.findChild("td").findChild("strong").text
    #             print(Discovered)
    #             if link:
    #                 print(link)
    #                 myfile.write(link + "+" + Discovered + '\n')               
    # except:
    #     print('ошибка')
    #     pass

    try:
        main_url: str = "https://www.prydwen.gg/star-rail/"
        r = requests.get(main_url)
        Parser: bs = bs(r.text, 'html.parser')
        tableRows = Parser.select("#gatsby-focus-wrapper > div > div.right-main > div.content.hsr > div.codes > div")
        links: list[str] = []
        code: list[str] = []
        # print(tableRows)
        try:
            os.remove("./codeHSR0.txt")
        except OSError:
  
            pass
        with open("codeHSR0.txt", "w", encoding="utf8") as myfile:
            for tag in tableRows:
                link: str = tag.findAll(recursive=False)[1].text
                link: str = tag.findChild("p").text
                if link:
                    # print(Discovered)
                    myfile.write(link.replace(' NEW!', '') + "+" + link + '\n')               
    except:
        print('ошибка')
        pass

    try:
        main_url: str = "https://www.gamesradar.com/games/action-rpg/zenless-zone-zero-codes/"
        r = requests.get(main_url)
        Parser: bs = bs(r.text, 'html.parser')
        tableRows = Parser.select("#article-body > ul")[0]
        links: list[str] = []
        code: list[str] = []
        # print(tableRows)
        try:
            os.remove("./codeZZZ0.txt")
        except OSError:
  
            pass
        with open("codeZZZ0.txt", "w", encoding="utf8") as myfile:
            for tag in tableRows:
                link: str = tag.text
                # link: str = tag.findChild('strong').text
                if link:
                    # print(Discovered)
                    myfile.write(link.replace(' – ', '+') + '\n')               
    except:
        print('ошибка')
        pass

if __name__ == "__main__":
    main()