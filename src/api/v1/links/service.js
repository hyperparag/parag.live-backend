const { Links } = require("../models");

exports.addLinks = async ({ body }) => {
    const response = {
      code: 201,
      status: "success",
      message: "Product added successfully",
    };
  
    try {
      const newProduct = new Links(body);
      await newProduct.save();
      return response;
    } catch (error) {
      console.log(error);
      response.code = 500;
      response.status = "failed";
      response.message = "Error. Try again";
      return response;
    }
  };


  exports.getLinks = async (req, res) => {


    Links.find({})
      .select("-__v -isDelete ")
      .sort({ _id: -1 })
      .lean()
      .exec((error, links) => {
        if (error) return res.status(400).json({ error });
        if (links) {
          res.status(200).json({ links });
        }
      });
  };


  // Only http(s) URLs (or a site-relative path) may be saved, so a link can
  // never be a javascript: URL.
  const safeUrl = (value) =>
    typeof value === "string" && /^(https?:\/\/|\/)/i.test(value.trim())
      ? value.trim()
      : undefined;

  exports.updateLinks = async ({
    id,
    shemale,
    meet,
    live,
    header,
    label1,
    url1,
    label2,
    url2,
    label3,
    url3,
  }) => {
    const response = {
      code: 200,
      status: "success",
      message: "Links updated successfully",
      data: {},
    };

    try {
      const link = await Links.findOne({
        _id: id,
      }).exec();
      if (!link) {
        response.code = 422;
        response.status = "failed";
        response.message = "No User data found";
        return response;
      }

      link.shemale = shemale ? shemale : link.shemale;
      link.meet = meet ? meet : link.meet;
      link.live = live ? live : link.live;
      link.header = header ? header : link.header;
      link.label1 = label1 ? String(label1).slice(0, 40) : link.label1;
      link.label2 = label2 ? String(label2).slice(0, 40) : link.label2;
      link.label3 = label3 ? String(label3).slice(0, 40) : link.label3;
      link.url1 = safeUrl(url1) || link.url1;
      link.url2 = safeUrl(url2) || link.url2;
      link.url3 = safeUrl(url3) || link.url3;

      await link.save();

      response.data.link = link;

      return response;
    } catch (error) {
      console.log(error);
      response.code = 500;
      response.status = "failed";
      response.message = "Error. Try again";
      return response;
    }
  };

  exports.getLinkService = async (req, res) => {
    const link = await Links.findOne({});
    const linkSingle = link.header;
    return linkSingle;
  };